"""Document-scoped OCR jobs. Workers write only private checkpoints and a staged PDF."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import threading
import time
import uuid

from ocr_component import OcrComponent
from ocr_inspect import inspect_page
from ocr_publish import atomic_json, backup_name, denied_by_sharing, prepare_handoff, publish, stamp
from sidecar import notes_path
from owned_process import start_owned_helper
from pdf_backend import ApiError, digest_file, valid_id

BUSY = {"queued","running","ready","locked","publishing","switched"}
HANDOFF = {"ready","locked","switched"}


def read(path, default=None):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default


class OcrJobs:
    def __init__(self, backend, translations):
        self.backend=backend
        self.translations=translations
        self.component=OcrComponent()
        self.root=backend.root/"ocr-jobs"
        self.pool=ThreadPoolExecutor(max_workers=1,thread_name_prefix="ocr-worker")
        self.checks=ThreadPoolExecutor(max_workers=1,thread_name_prefix="ocr-inspect")
        self.checking={}
        self.scans={}
        self.jobs={}
        self.futures={}
        self.gates={}
        self.last_seen={}
        self.stopping=threading.Event()
        self.process=None
        self.lock=threading.RLock()
        self.closed=False
        for record in self.root.glob("*/state.json"):
            j=read(record)
            identifier=record.parent.name
            valid_id(identifier)
            self.jobs[identifier]=j
            if j["state"] in BUSY or j["state"] in ("failed","paused"):
                # Only finish an interrupted physical switch. A paused or queued original waits for its tab.
                try:
                    work=self.work(identifier,j)
                    journal=read(work/"publish.json")
                    if journal and not (Path(j["path"]).parent/(".pdfnoter-ocr-"+j["id"])/"result.pdf").exists() and digest_file(Path(journal["path"]))==journal["new"]:
                        prepared=prepare_handoff(work,j["pages"])
                        backup=backend._call(publish,backend,identifier,work,prepared)
                        self.save(identifier,state="done",backup=backup,percent=100)
                        self.cleanup_stage(identifier)
                    elif j["state"] in BUSY:
                        self.save(identifier,state="paused")
                except Exception as exc:
                    self.save(identifier,state="failed",error=str(exc))
        self.reaper=threading.Thread(target=self._expire_unloaded_tabs,daemon=True)
        self.reaper.start()

    def _expire_unloaded_tabs(self):
        while not self.stopping.wait(20):
            with self.lock:
                for d,last in list(self.last_seen.items()):
                    j=self.jobs.get(d)
                    if j and time.monotonic()-last>240 and j["state"] in ("queued","running","ready","locked"):
                        (self.work(d,j)/"pause").touch()
                        self.save(d,state="paused")
                        self.last_seen.pop(d,None)

    def work(self,d,j):
        return self.root/d/j["id"]

    def save(self,d,**fields):
        j=self.jobs[d]
        j.update(fields)
        atomic_json(self.root/d/"state.json",j)

    def source(self,d):
        def fetch():
            row=self.backend._row(d)
            if not row["source_path"]:
                raise ApiError("请先重新定位原 PDF。",409)
            return self.backend._check_source(row),row["fingerprint"],row["page_count"]
        return self.backend._call(fetch)

    def _inspect(self,d,source,fp,total):
        inv=self.root/d/("inventory-"+fp)
        inv.mkdir(parents=True,exist_ok=True)
        sums={"pages":total,"selectablePages":0,"selectableLines":0,"ocrPages":0,"ocrLines":0,"nativePages":0,"uncertainPages":0,"candidates":0}
        initial=stamp(source)
        for i in range(total):
            if self.closed:
                raise InterruptedError()
            if stamp(source)!=initial:
                raise ApiError("检查期间原 PDF 有变化。",409)
            def extract():
                if self.backend._row(d)["fingerprint"]!=fp:
                    raise ApiError("原 PDF 已更新。",409)
                document = self.backend._open(d)
                try:
                    return inspect_page(document[i])
                except (OSError, MemoryError):
                    raise
                except Exception as error:
                    return {"error":str(error)[:500] or type(error).__name__,
                            "candidate":False,"counts":{},"selectableLines":0,"lines":[],"retained":[]}
            page=self.backend._call(extract)
            atomic_json(inv/(str(i)+".json"),page)
            counts=page["counts"]
            if page.get("error"):
                sums.setdefault("failedPages",[]).append({"page":i+1,"reason":page["error"]})
            sums["selectableLines"]+=page["selectableLines"]
            sums["selectablePages"]+=bool(page["selectableLines"])
            sums["ocrLines"]+=counts.get("ocr",0)
            sums["ocrPages"]+=bool(counts.get("ocr"))
            sums["nativePages"]+=bool(counts.get("native"))
            sums["uncertainPages"]+=bool(counts.get("uncertain"))
            sums["candidates"]+=page["candidate"]
            self.scans[d]={"state":"checking","processed":i+1,"pages":total}
        result=dict(sums,state="complete",fingerprint=fp)
        atomic_json(inv/"summary.json",result)
        self.scans[d]=result
        return inv

    def inspect(self,d):
        path,fp,count=self.source(d)
        inv=self.root/d/("inventory-"+fp)
        with self.lock:
            saved=read(inv/"summary.json")
            if saved and "selectableLines" in saved:
                self.scans[d]=saved
            elif (d,fp) not in self.checking or self.checking[d,fp].done():
                self.scans[d]={"state":"checking","processed":0,"pages":count}
                def check():
                    try:
                        return self._inspect(d,path,fp,count)
                    except Exception as exc:
                        self.scans[d]={"state":"failed","error":str(exc)}
                        raise
                self.checking[d,fp]=self.checks.submit(check)
        return self.snapshot(d)

    def snapshot(self,d,handle=None):
        valid_id(d)
        with self.lock:
            j=self.jobs.get(d)
            public=None
            if j:
                if handle and handle==j.get("handle") and j["state"] in BUSY:
                    self.last_seen[d]=time.monotonic()
                public={k:j[k] for k in ("id","state","mode","profile","percent","error","backup","report") if k in j}
                if j["state"]=="running":
                    p=read(self.work(d,j)/"progress.json",{})
                    stage=p.get("stage")
                    if stage in {"recognize","compose","verify"}:
                        base,width={"recognize":(2,70),"compose":(72,14),"verify":(86,12)}[stage]
                        public.update(stage=stage,processed=p["pages"],pages=j["pages"],percent=base+int(width*p["pages"]/j["pages"]))
            return {"installed":self.component.available(),"inspection":self.scans.get(d),"job":public,
                    "owns":bool(j and handle and handle==j.get("handle"))}

    def begin(self,d,body,resume=False):
        handle=body.get("handle")
        if not isinstance(handle,str) or not 1<=len(handle)<=128:
            raise ApiError("阅读标签无效。")
        if resume:
            path, fingerprint, _ = self.source(d)
            with self.lock:
                previous=self.jobs.get(d)
                if previous and previous["state"] in {"paused","failed"} and previous["fingerprint"]==fingerprint and previous["path"]!=str(path):
                    self.save(d,path=str(path))
            with self.lock:
                j=self.jobs.get(d)
                recovering=j and j["state"] in {"paused","failed"}
            if recovering:
                work=self.work(d,j)
                journal=read(work/"publish.json")
                stage=Path(j["path"]).parent/(".pdfnoter-ocr-"+j["id"])
                if journal and not (stage/"result.pdf").exists() and digest_file(Path(j["path"]))==journal["new"]:
                    prepared=prepare_handoff(work,j["pages"])
                    backup=self.backend._call(publish,self.backend,d,work,prepared)
                    with self.lock:
                        self.scans.pop(d,None)
                        self.save(d,state="switched",handle=handle,backup=backup,error=None,percent=99)
                    return self.snapshot(d,handle)
        path,fp,total=self.source(d)
        self.inspect(d)
        with self.lock:
            if not self.component.available():
                raise ApiError("请先安装 OCR 组件。",409)
            existing=self.jobs.get(d)
            if existing and existing["state"] in BUSY:
                if existing.get("handle")!=handle:
                    raise ApiError("另一个阅读标签正在处理这份 PDF。",409)
                return self.snapshot(d)
            if resume:
                if not existing or existing["state"] not in {"paused","failed"} or existing["fingerprint"]!=fp:
                    raise ApiError("没有与当前原件匹配的 OCR 断点。",409)
                j=existing
                if self.futures.get(d) and not self.futures[d].done():
                    raise ApiError("正在保存上一页的断点，请稍候。",409)
            else:
                mode,profile=body.get("mode"),body.get("profile")
                if mode not in ("fill","redo") or profile not in ("auto","en","cjk"):
                    raise ApiError("OCR 参数无效。")
                if existing and existing["state"]=="paused":
                    raise ApiError("请先继续或放弃上次 OCR 任务。",409)
                j={"id":uuid.uuid4().hex,"path":str(path),"fingerprint":fp,"pages":total,"mode":mode,"profile":profile,"percent":0}
                self.jobs[d]=j
            work=self.work(d,j)
            work.mkdir(parents=True,exist_ok=True)
            (work/"pause").unlink(missing_ok=True)
            self.save(d,handle=handle,state="queued",error=None)
            self.last_seen[d]=time.monotonic()
            self.futures[d]=self.pool.submit(self.run,d,j,work)
        return self.snapshot(d)

    def run(self,d,j,work):
        try:
            with self.lock:
                if self.closed or (work/"pause").exists():
                    return
                self.save(d,state="running")
            component=self.component.verify()
            path=Path(j["path"])
            fp=j["fingerprint"]
            inventory=self.root/d/("inventory-"+fp)
            if not (inventory/"summary.json").exists():
                self.checking[d,fp].result()
            initial=stamp(path)
            if digest_file(path)!=fp or stamp(path)!=initial:
                raise ApiError("原 PDF 已改变，请重新检查。",409)
            stage=path.parent/(".pdfnoter-ocr-"+j["id"])
            stage.mkdir(exist_ok=True)
            cfg={"path":str(path),"parent":os.getpid(),"inventory":str(inventory),"stage":str(stage/"result.pdf"),
                 "mode":j["mode"],"profile":j["profile"],"key":hashlib.sha256(
                     (fp+self.component.pin+j["profile"]+j["mode"]+"-pipeline-1").encode()).hexdigest()}
            atomic_json(work/"request.json",cfg)
            result=read(work/"result.json")
            if result and result.get("sha256") and (not (stage/"result.pdf").is_file() or digest_file(stage/"result.pdf")!=result["sha256"]):
                result=None
            if not result:
                for start in range(0,j["pages"],20):
                    if not self.worker(work,component,"recognize",start,min(j["pages"],start+20)):
                        return
                if not self.worker(work,component,"compose",0,j["pages"]):
                    return
                result=read(work/"result.json")
            if not result:
                raise ApiError("缺少已校验的 OCR 成品。")
            if not result["lines"]:
                with self.lock:
                    if not (work/"pause").exists():
                        self.save(d,state="empty",percent=100,report=result)
                self.cleanup_stage(d)
                return
            journal=work/"publish.json"
            if not journal.exists():
                with path.open("rb") as src,(stage/"original.pdf").open("wb") as dest:
                    shutil.copyfileobj(src,dest,1024*1024)
                    dest.flush()
                    os.fsync(dest.fileno())
                if digest_file(stage/"original.pdf")!=fp or stamp(path)!=initial:
                    raise ApiError("原件已改变，已停止换版。",409)
                atomic_json(journal,{"job":j["id"],"path":str(path),"sourceStamp":initial,"old":fp,
                                     "new":result["sha256"],"backup":str(backup_name(path))})
            with self.lock:
                if not (work/"pause").exists():
                    self.save(d,state="ready",percent=99,report=result)
        except Exception as error:
            with self.lock:
                if not self.closed and not (work/"pause").exists():
                    self.save(d,state="failed",error=str(error))

    def worker(self,work,component,mode,start,end):
        with self.lock:
            if self.closed or (work/"pause").exists():
                return False
            (work/"error.json").unlink(missing_ok=True)
            python=sys.executable if sys.platform.startswith("linux") else str(component/"python.exe")
            command=[python,"-I","-B","-X","utf8",str(self.component.script),mode,str(work),str(start),str(end)]
            flags=subprocess.CREATE_NO_WINDOW | subprocess.BELOW_NORMAL_PRIORITY_CLASS if os.name=="nt" else 0
            with (work/"worker.log").open("ab") as log:
                self.process=start_owned_helper(command,stdin=subprocess.DEVNULL,stdout=log,stderr=log,creationflags=flags,cwd=component)
                process=self.process
        code=process.wait()
        with self.lock:
            self.process=None
            if self.closed or (work/"pause").exists():
                return False
        if code:
            error=read(work/"error.json",{}).get("message")
            raise ApiError(error or "OCR 进程未完成，请查看 "+str(work/"worker.log"))
        return True

    def command(self,d,action,body):
        valid_id(d)
        if action=="inspect":
            return self.inspect(d)
        with self.lock:
            gate=self.gates.setdefault(d,threading.RLock())
        with gate:
            return self._command(d,action,body)

    def _command(self,d,action,body):
        if action in ("start","resume"):
            return self.begin(d,body,action=="resume")
        with self.lock:
            j=self.jobs.get(d)
            if not j or j["id"]!=body.get("id"):
                raise ApiError("OCR 任务已变化。",409)
            work=self.work(d,j)
            if action=="pause":
                if j["handle"]!=body.get("handle"):
                    raise ApiError("OCR 任务属于其他标签。",409)
                if j["state"]=="switched":
                    self.save(d,state="awaitingOpen")
                elif j["state"] in BUSY:
                    (work/"pause").touch()
                    self.save(d,state="paused")
                future=self.futures.get(d)
            elif action=="discard" and j["state"] in ("paused","failed"):
                if self.futures.get(d) and not self.futures[d].done():
                    raise ApiError("正在保存 OCR 断点，请稍候。",409)
                journal=read(work/"publish.json")
                if journal and digest_file(Path(j["path"]))!=j["fingerprint"]:
                    raise ApiError("请先恢复未完成的换版。",409)
                self.save(d,state="discarded")
                self.cleanup_stage(d)
                return self.snapshot(d)
            elif action=="ack" and j["state"] in ("switched","done","awaitingOpen"):
                if j["state"]!="awaitingOpen" and j["handle"]!=body.get("handle"):
                    raise ApiError("换版任务属于其他标签。",409)
                self.save(d,state="done",percent=100)
                self.cleanup_stage(d)
                return self.snapshot(d)
            elif action=="publish" and j["state"] in HANDOFF and j["handle"]==body.get("handle"):
                if j["state"]=="switched":
                    return self.snapshot(d)
                self.save(d,state="publishing")
                future=None
            else:
                raise ApiError("当前任务不能执行此操作。",409)
        if action=="pause":
            if future and future.running():
                future.result(timeout=120)
            return self.snapshot(d)
        try:
            prepared=prepare_handoff(work,j["pages"])
            with self.translations.lock:
                worker=self.translations.running.get(d)
                if worker:
                    info=self.translations.catalog(d)["job"]
                    if info and (info["state"]=="assembling" or info["processedPages"]<j["pages"]):
                        raise ApiError("正在等待翻译的文件读取完成。",425)
                    self.backend._call(self.backend._evict_document,d)
                    if any(denied_by_sharing(p) for p in (Path(j["path"]),notes_path(j["path"])) if p.exists()):
                        raise ApiError("等待解除文件占用。",423)
                    self.translations.pause(d)
                    worker.process.wait(timeout=5)
                backup=self.backend._call(publish,self.backend,d,work,prepared)
            with self.lock:
                self.scans.pop(d,None)
                self.save(d,state="switched",backup=backup)
        except Exception as exc:
            with self.lock:
                if getattr(exc,"status",None)==423 or any(denied_by_sharing(p) for p in (Path(j["path"]),notes_path(j["path"])) if p.exists()):
                    self.save(d,state="locked",error=None)
                elif getattr(exc,"status",None)==425:
                    self.save(d,state="ready",error=None)
                else:
                    self.save(d,state="failed",error=str(exc))
        return self.snapshot(d)

    def cleanup_stage(self,d):
        j=self.jobs[d]
        stage=Path(j["path"]).parent/(".pdfnoter-ocr-"+j["id"])
        for name in ("original.pdf","result.pdf","notes.tmp"):
            (stage/name).unlink(missing_ok=True)
        try:
            stage.rmdir()
        except OSError:
            pass

    def close(self):
        self.stopping.set()
        with self.lock:
            self.closed=True
            for d,j in self.jobs.items():
                if j["state"] in {"queued","running","ready","locked"}:
                    (self.work(d,j)/"pause").touch()
                    self.save(d,state="paused")
            if self.process and self.process.poll() is None:
                self.process.terminate()
        self.pool.shutdown(wait=True)
        self.checks.shutdown(wait=True)
