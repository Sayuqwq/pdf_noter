"""Recoverable publication. Keep one complete original at all times and rebind only matching data."""
from collections import defaultdict, deque
from contextlib import nullcontext
import json
import os
from pathlib import Path
import shutil
import sqlite3
import tempfile
import time
import zipfile

from pdf_backend import ApiError, digest_file
from sidecar import locked, notes_path, read_package
from translation_store import TranslationSource, database, OPEN_STATES


def atomic_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True,exist_ok=True)
    fd,name=tempfile.mkstemp(dir=str(path.parent),suffix=".tmp")
    try:
        with os.fdopen(fd,"w",encoding="utf-8") as out:
            json.dump(value,out,ensure_ascii=False,allow_nan=False,separators=(",",":"))
            out.flush()
            os.fsync(out.fileno())
        for attempt in range(5):
            try:
                os.replace(name,path)
                break
            except OSError as error:
                if getattr(error,"winerror",None) not in (5,32,33) or attempt==4:
                    raise
                time.sleep(0.02*(attempt+1))
    finally:
        Path(name).unlink(missing_ok=True)


def load_json(path):
    return Path(path).read_text(encoding="utf-8")


def stamp(path):
    st=path.stat()
    return [st.st_size,st.st_mtime_ns,st.st_ino]


def matching_translation(payload):
    item=json.loads(payload)
    return json.dumps([item.get(k) for k in ("text","kind","rect","protectedTokens")],sort_keys=True,ensure_ascii=False)


def reuse_answers(conn, job_id, page, records):
    old=defaultdict(deque)
    for r in conn.execute("SELECT payload,answer,kept FROM segments WHERE job=? AND page=? AND ordinal<0 ORDER BY ordinal DESC",(job_id,page)):
        old[matching_translation(r[0])].append((r[1],r[2]))
    conn.execute("DELETE FROM segments WHERE job=? AND page=? AND ordinal<0",(job_id,page))
    accepted=0
    for identifier,index,ordinal,key,payload in records:
        candidates=old.get(matching_translation(payload))
        pair=candidates.popleft() if candidates else None
        conn.execute("INSERT INTO segments(job,page,ordinal,id,payload,batch,answer,kept) VALUES(?,?,?,?,?,?,?,?)",
                     (identifier,index,ordinal,key,payload,"ocr-retained" if pair else None,pair[0] if pair else None,pair[1] if pair else 0))
        accepted+=bool(pair)
    return accepted


def rebind_translations(conn, new):
    from translation_jobs import owner_alive
    from translation_store import release_job
    jobs=conn.execute("SELECT * FROM jobs WHERE state IN "+OPEN_STATES+" OR state='failed'").fetchall()
    for row in jobs:
        job=row['id']
        if row['state']=='prepared':
            continue
        if owner_alive(row):
            raise ApiError("译本库仍由另一个阅读器使用。请在该实例暂停翻译。",423)
        conn.execute("DELETE FROM batches WHERE job=?",(job,))
        conn.execute("DELETE FROM segments WHERE job=? AND answer IS NULL AND kept=0",(job,))
        conn.execute("UPDATE segments SET ordinal=-1-ordinal,id='ocr-held:'||id,batch='ocr-retained' WHERE job=? AND ordinal>=0",(job,))
        conn.execute("DELETE FROM page_results WHERE job=?",(job,))
        conn.execute("UPDATE jobs SET scanned=0,built=0,total=0,submitted=0 WHERE id=?",(job,))
        release_job(conn,job,'paused')
    conn.execute("UPDATE identity SET fingerprint=?",(new,))


def rebind_notes(pdf, old, new, count, prepare):
    path=notes_path(pdf)
    tmp=prepare/"notes.tmp"
    if not path.is_file():
        return False
    try:
        with read_package(path,new,count):
            return False
    except Exception:
        pass
    with read_package(path,old,count) as (data,archive):
        data["pdf"]["sha256"]=new
        with tmp.open("wb") as stream:
            with zipfile.ZipFile(stream,"w") as target:
                target.writestr("annotations.json",json.dumps(data,ensure_ascii=False,allow_nan=False,separators=(",",":")),compress_type=zipfile.ZIP_DEFLATED)
                for item in archive.infolist():
                    if item.filename!="annotations.json":
                        with archive.open(item) as src,target.open(item.filename,"w") as dst:
                            shutil.copyfileobj(src,dst,1024*1024)
            stream.flush()
            os.fsync(stream.fileno())
    return True


def backup_name(path):
    n=1
    while True:
        suffix="_NoOCR" if n==1 else "_NoOCR_"+str(n)
        candidate=path.with_name(path.stem+suffix+path.suffix)
        if not candidate.exists():
            return candidate
        n+=1


def reserve_backup(source, private_backup, journal_path, journal):
    candidate=Path(journal["backup"])
    while True:
        if candidate.exists():
            if not private_backup.exists() and (stamp(candidate)==journal.get("backupStamp") or digest_file(candidate)==journal["old"]):
                return candidate
            candidate=backup_name(source)
            journal["backup"]=str(candidate)
            atomic_json(journal_path,journal)
        try:
            if os.name=="nt":
                os.rename(private_backup,candidate)  # Windows refuses to overwrite an existing destination.
            else:
                os.link(private_backup,candidate)
                private_backup.unlink()
            journal["backupStamp"]=stamp(candidate)
            atomic_json(journal_path,journal)
            return candidate
        except FileExistsError:
            continue


def denied_by_sharing(path):
    if not path or os.name!="nt":
        return False
    import ctypes as c
    from ctypes import wintypes as w
    kernel=c.WinDLL("kernel32",use_last_error=True)
    kernel.CreateFileW.argtypes=[w.LPCWSTR,w.DWORD,w.DWORD,c.c_void_p,w.DWORD,w.DWORD,w.HANDLE]
    kernel.CreateFileW.restype=w.HANDLE
    handle=kernel.CreateFileW(str(path),0x10000,7,None,3,0,None)
    if handle==c.c_void_p(-1).value:
        return c.get_last_error() in (32,33)
    kernel.CloseHandle(w.HANDLE(handle))
    return False


def prepare_handoff(directory, pages):
    """Stream large files off the rendering thread. The final CAS checks each stamp again."""
    journal=json.loads(load_json(directory/"publish.json"))
    src=Path(journal["path"])
    stage=src.parent/(".pdfnoter-ocr-"+journal["job"])
    path=notes_path(src)
    result=stage/"result.pdf"
    snapshot={"notes":stamp(path) if path.exists() else None,"source":stamp(src),
              "result":stamp(result) if result.exists() else None}
    prepared=directory/"prepared.json"
    if prepared.exists():
        previous=json.loads(load_json(prepared))
        if previous["snapshot"]==snapshot and (not previous["notes"] or (stage/"notes.tmp").is_file()):
            return previous
    current=digest_file(src)
    if current not in (journal["old"],journal["new"]):
        raise ApiError("识别期间原文件已改变，已保留原件和识别结果。",409)
    if current==journal["old"] and (not result.exists() or digest_file(result)!=journal["new"]):
        raise ApiError("成品 PDF 指纹不符，换版已停止。",409)
    migrate=rebind_notes(src,journal["old"],journal["new"],pages,stage)
    if (stamp(path) if path.exists() else None)!=snapshot["notes"] or stamp(src)!=snapshot["source"]:
        raise ApiError("批注或原件正在更新，将重新核对。",425)
    value={"snapshot":snapshot,"current":current,"notes":migrate}
    atomic_json(prepared,value)
    return value


def publish(backend, document_id, directory, prepared):
    """Called on the native owner thread. Reentrant after each individual durable step."""
    try:
        return _publish(backend,document_id,directory,prepared)
    except ApiError as error:
        cause=error.__cause__
        if isinstance(cause,sqlite3.OperationalError) and "locked" in str(cause).lower():
            raise ApiError("请关闭占用译本库的其他程序。",423) from error
        raise
    except OSError as error:
        code=getattr(error,"winerror",None)
        if code in (32,33) or (code==5 and any(denied_by_sharing(p) for p in (error.filename,error.filename2))):
            raise ApiError("请关闭占用 PDF 或其批注的其他程序。",423) from error
        raise ApiError("换版时无法访问文件：" + str(error),507) from error


def _publish(backend, document_id, directory, prepared):
    journal_path=directory/"publish.json"
    j=json.loads(load_json(journal_path))
    row=backend._row(document_id)
    src=Path(row["source_path"])
    stage=src.parent/(".pdfnoter-ocr-"+j["job"])
    if str(src)!=j["path"] or row["fingerprint"] not in (j["old"],j["new"]):
        raise ApiError("原文档标识已经改变，换版已停止。",409)
    with locked(notes_path(src)):
        actual=stamp(src)
        snap=prepared["snapshot"]
        attached=notes_path(src)
        current=prepared["current"]
        if (actual!=snap["source"] or (stamp(attached) if attached.exists() else None)!=snap["notes"]
                or (current==j["old"] and stamp(stage/"result.pdf")!=snap["result"])):
            raise ApiError("文件刚刚更新，将重新核对。",425)
        if row["sidecar_ready"] and not notes_path(src).is_file():
            raise ApiError("原批注包已移动，请先找回批注包。",409)
        source=TranslationSource(src,j["old"],row["page_count"])
        # Recovery may find either identity, depending on the last durable commit.
        already=False
        if source.database.exists():
            try:
                with database(TranslationSource(src,j["new"],source.pages)):
                    already=True
            except ApiError:
                pass
        context=database(source,write=True) if source.database.exists() and not already else nullcontext(None)
        backend._evict_document(document_id)
        if any(denied_by_sharing(p) for p in (src,attached) if p.exists()):
            raise ApiError("请关闭占用 PDF 或批注包的其他程序。",423)
        with context as conn:
            if conn is not None:
                rebind_translations(conn,j["new"])  # Committed only after the PDF and notes succeed.
            migrate=prepared["notes"]
            backup=reserve_backup(src,stage/"original.pdf",journal_path,j)
            if current==j["old"]:
                if stamp(src)!=actual:
                    raise ApiError("换版前原文件有变化，请重新检查。",409)
                os.replace(stage/"result.pdf",src)
            if migrate:
                os.replace(stage/"notes.tmp",notes_path(src))
        stat=src.stat()
        with backend.db:
            backend.db.execute("UPDATE documents SET fingerprint=?,source_size=?,source_mtime_ns=? WHERE id=?",
                               (j["new"],stat.st_size,stat.st_mtime_ns,document_id))
        # Retain the exact, verified output relationship after the temporary OCR job is retired.
        if j["old"]!=j["new"]:
            from note_sync_snapshot import local_lineage, remember_lineage
            prior=local_lineage(backend.root,src,j["new"])
            if not prior:
                remember_lineage(backend.root,src,local_lineage(backend.root,src,j["old"])+[[j["old"],j["new"]]])
        pin_path=backend.root/"ai-style-references.json"
        if pin_path.exists():
            pins=json.loads(load_json(pin_path))
            changed=False
            for pin in pins.values():
                if isinstance(pin,dict) and pin.get("documentId")==document_id and pin.get("fingerprint")==j["old"]:
                    pin["fingerprint"]=j["new"]
                    changed=True
            if changed:
                atomic_json(pin_path,pins)
        return str(backup)
