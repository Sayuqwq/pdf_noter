"""Independent offline OCR process. The service owns publication and all reader data."""
import ctypes
from collections import Counter
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import threading
import time

# On Linux the reader and the isolated OCR process share the Python runtime,
# but only the worker loads the pinned OCR wheels (including its own Pillow).
linux_pack = sys.platform.startswith("linux") and __name__ == "__main__"
if linux_pack:
    sys.path.insert(0, str(Path.cwd() / "site-packages"))
    os.environ.update(OPENBLAS_NUM_THREADS="1", OMP_NUM_THREADS="2")
    os.nice(5)
sys.path.insert(0,str(Path(__file__).resolve().parent))
import pikepdf
import pypdfium2 as pdfium
from layer import normalize, pdf_text, render_chunk, restore_drawing, strip_ocr, verify_page
from recognize import engine, page_image, read_rows


def atomic(path, data):
    temp=path.with_suffix(".writing")
    with temp.open("w",encoding="utf-8") as fp:
        json.dump(data,fp,ensure_ascii=False,allow_nan=False,separators=(",",":"))
        fp.flush()
        os.fsync(fp.fileno())
    for attempt in range(5):
        try:
            os.replace(temp,path)
            return
        except OSError as error:
            if getattr(error,"winerror",None) not in (5,32,33) or attempt==4:
                raise
            time.sleep(0.02*(attempt+1))


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def signature(data):
    return hashlib.sha256(json.dumps(data,ensure_ascii=False,sort_keys=True,allow_nan=False).encode()).hexdigest()


class ModelUnavailable(RuntimeError):
    pass


def page_failure(stage, error):
    return {"stage":stage, "reason":str(error)[:500] or type(error).__name__}


def page_digest(page):
    """Compare untouched pages that the native verifier cannot render."""
    with pikepdf.Pdf.new() as single, tempfile.TemporaryFile() as stream:
        single.pages.append(page)
        single.save(stream, deterministic_id=True)
        stream.seek(0)
        return hashlib.file_digest(stream, "sha256").digest()


def compose_verified(directory, source, stage, profile, load, page_info, progress):
    report = {"lines":0,"pages":0,"warnings":[],"profile":profile,"providers":[],"noTextPages":[],"failures":[]}
    failures, line_counts, drawings = {}, {}, {}
    def composition_failure(index, error):
        failures[index] = page_failure("compose", error)
    with tempfile.TemporaryDirectory(dir=directory) as scratch, pikepdf.open(source) as pdf:
        chunk = []
        for i in range(len(pdf.pages)):
            if (directory/"pause").exists():
                return
            data = load(i)
            if data.get("provider") and data["provider"] not in report["providers"]:
                report["providers"].append(data["provider"])
            if data["warnings"]:
                report["warnings"].append({"page":i+1,"reasons":data["warnings"]})
            if data.get("failure"):
                failures[i] = data["failure"]
            elif data["rows"]:
                chunk.append((i,data))
                line_counts[i] = len(data["rows"])
            elif not page_info(i)["lines"]:
                report["noTextPages"].append(i+1)
            if len(chunk)==20 or i+1==len(pdf.pages):
                drawings.update(render_chunk(pdf,chunk,Path(scratch),composition_failure))
                chunk.clear()
            progress("compose",i+1)

        while drawings:
            pdf.save(stage,compress_streams=False)
            rejected = []
            with (pikepdf.open(source) as a, pikepdf.open(stage) as b,
                  pdfium.PdfDocument(source) as orig, pdfium.PdfDocument(stage) as final):
                if len(a.pages)!=len(b.pages) or len(orig)!=len(final):
                    raise ValueError("页数发生变化。")
                for i in range(len(orig)):
                    if (directory/"pause").exists():
                        return
                    record = load(i) if i in drawings else {"rows":[]}
                    try:
                        with closing(orig[i]) as pa, closing(final[i]) as pb:
                            verify_page(a.pages[i],b.pages[i],pa,pb,record)
                    except (OSError, MemoryError):
                        raise
                    except Exception as exc:
                        if i in drawings:
                            failures[i] = page_failure("verify",exc)
                            rejected.append(i)
                        elif page_digest(a.pages[i]) != page_digest(b.pages[i]):
                            raise ValueError(f"第 {i+1} 页无法确认已保留原页：{exc}") from exc
                        else:
                            failures.setdefault(i,page_failure("verify",exc))
                    progress("verify",i+1)
            if not rejected:
                break
            for i in rejected:
                restore_drawing(pdf.pages[i],drawings.pop(i))
            # Save and check the actual final file after removing rejected overlays.

    report["pages"] = len(drawings)
    report["lines"] = sum(line_counts[i] for i in drawings)
    report["failures"] = [dict(page=i+1,**failures[i]) for i in sorted(failures)]
    if drawings:
        with stage.open("rb") as stream:
            report["sha256"]=hashlib.file_digest(stream,"sha256").hexdigest()
    else:
        stage.unlink(missing_ok=True)
    atomic(directory/"result.json",report)


def watch_parent(pid):
    if sys.platform.startswith("linux"):
        while os.getppid()==pid:
            time.sleep(1)
        os._exit(2)
    if os.name!="nt":
        return
    kernel=ctypes.WinDLL("kernel32",use_last_error=True)
    kernel.OpenProcess.restype=ctypes.c_void_p
    handle=kernel.OpenProcess(0x100000,False,pid)
    if not handle or kernel.WaitForSingleObject(ctypes.c_void_p(handle),0xffffffff)==0:
        os._exit(2)


def main():
    mode,directory,start,end=sys.argv[1:]
    directory=Path(directory)
    cfg=read(directory/"request.json")
    threading.Thread(target=watch_parent,args=(cfg["parent"],),daemon=True).start()
    source=Path(cfg["path"])
    work=directory/"pages"
    work.mkdir(exist_ok=True)
    inventory=Path(cfg["inventory"])
    models=(Path.cwd() if linux_pack else Path(sys.base_prefix))/"models"
    def page_info(i):
        return read(inventory/f"{i}.json")
    def progress(stage,n):
        atomic(directory/"progress.json",{"stage":stage,"pages":n})
    def checked(i,profile):
        try:
            entry=read(work/f"{i}.json")
            data=entry["data"]
            if (data["index"]==i and data["key"]==cfg["key"] and data["profile"]==profile
                    and entry["sha256"]==signature(data)):
                return data
        except (OSError,ValueError,KeyError,TypeError):
            pass
        return None
    def replacement_proved(pdf,index,info):
        if cfg["mode"]!="redo" or not info["counts"].get("ocr") or info["counts"].get("uncertain"):
            return False
        try:
            with pikepdf.Pdf.new() as sample:
                sample.pages.append(pdf.pages[index])
                if not strip_ocr(sample,sample.pages[0]):
                    return False
                import io
                buffer=io.BytesIO()
                sample.save(buffer)
                with pdfium.PdfDocument(buffer.getvalue()) as clean:
                    page=clean[0]
                    try:
                        return Counter(normalize(pdf_text(page)))==Counter(normalize("".join(info["retained"])))
                    finally:
                        page.close()
        except (ValueError,RuntimeError,pikepdf.PdfError):
            return False
    def covers_old(rows, info, w,h):
        for kind,rect in info["lines"]:
            if kind!="ocr":
                continue
            x=(rect[0]+rect[2])*w/2
            y=(rect[1]+rect[3])*h/2
            if not any(box[0]-2<=x<=box[2]+2 and box[1]-2<=y<=box[3]+2 for _,box,_ in rows):
                return False
        return True
    profile_path=directory/"profile.json"
    profile=cfg["profile"]
    if profile=="auto" and profile_path.exists():
        profile=read(profile_path)["profile"]
    if mode=="recognize":
        instance=None
        provider=None
        def start_engine(lang, cpu_only=False):
            try:
                return engine(lang,models,cpu_only=cpu_only)
            except Exception as exc:
                raise ModelUnavailable(str(exc)) from exc
        def recognize(im, lang):
            nonlocal instance,provider
            if instance is None:
                instance,provider=start_engine(lang)
            try:
                return instance(im)
            except Exception:
                if provider=="CPU":
                    raise
                instance,provider=start_engine(lang,cpu_only=True)
                return instance(im)
        with pdfium.PdfDocument(source) as doc, pikepdf.open(source) as pdf:
            if profile=="auto":
                def cjk(text):
                    ideographs=len(re.findall(r"[\u3040-\u30ff\u3400-\u9fff]",text))
                    latin=len(re.findall(r"[A-Za-z]",text))
                    return ideographs>=4 and ideographs>=.04*(ideographs+latin)
                metadata=doc.get_metadata_dict()
                evidence=" ".join(str(metadata.get(k,"")) for k in ("Title","Subject"))
                if cjk(evidence):
                    profile="cjk"
                else:
                    profile="en"
                    samples=[]
                    for i in sorted(set([min(1,len(doc)-1),len(doc)//3,len(doc)//2])):
                        info=page_info(i)
                        if cjk("".join(info["retained"])):
                            profile="cjk"
                            break
                        if info["candidate"]:
                            try:
                                with closing(doc[i]) as page:
                                    im,_=page_image(page,info,False)
                                    result=recognize(im,"cjk")
                                    samples.extend(result.txts or [])
                            except (ModelUnavailable,OSError,MemoryError):
                                raise
                            except Exception:
                                continue  # The recognition pass records page-specific failures.
                    if cjk(" ".join(samples)):
                        profile="cjk"
                    if profile=="en":
                        instance=None
                atomic(profile_path,{"profile":profile})
            for i in range(int(start),int(end)):
                if (directory/"pause").exists():
                    return
                if checked(i,profile):
                    progress("recognize",i+1)
                    continue
                info=page_info(i)
                data={"index":i,"key":cfg["key"],"profile":profile,"rows":[],"replace":False,"warnings":[]}
                if info["counts"].get("uncertain"):
                    data["warnings"].append("存在无法确认的文字区域，已保留")
                if info.get("error"):
                    data["failure"] = page_failure("inspect",info["error"])
                elif info["candidate"]:
                    try:
                        redo=replacement_proved(pdf,i,info)
                        if cfg["mode"]=="redo" and info["counts"].get("ocr") and not redo:
                            data["warnings"].append("旧文字层不能安全移除，已保留")
                        with closing(doc[i]) as page:
                            while True:
                                im,dpi=page_image(page,info,redo)
                                rows=read_rows(recognize(im,profile),*im.size)
                                if redo and not covers_old(rows,info,*im.size):
                                    redo=False
                                    data["warnings"].append("新识别未覆盖全部旧行，已保留旧层")
                                    continue
                                data.update(width=im.width,height=im.height,dpi=dpi,rows=rows,replace=redo,provider=provider)
                                if any(score<.7 for _,_,score in rows):
                                    data["warnings"].append("含低置信识别行，建议核对")
                                break
                    except (ModelUnavailable,OSError,MemoryError):
                        raise
                    except Exception as exc:
                        data["failure"] = page_failure("recognize",exc)
                atomic(work/f"{i}.json",{"sha256":signature(data),"data":data})
                progress("recognize",i+1)
        return
    def load(i):
        data=checked(i,profile)
        if data is None:
            raise ValueError(f"第 {i+1} 页断点无效，请继续任务以重新识别。")
        return data
    compose_verified(directory,source,Path(cfg["stage"]),profile,load,page_info,progress)

if __name__=="__main__":
    try:
        main()
    except Exception as error:
        if len(sys.argv)>2:
            atomic(Path(sys.argv[2])/"error.json",{"message":str(error)})
        raise
