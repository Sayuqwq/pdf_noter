"""Recoverable, compare-and-swap installation of a verified Git tree next to a local PDF."""
from contextlib import nullcontext
import json
import os
from pathlib import Path
import shutil
import tempfile

from note_sync_editions import apply_editions, edition_metadata
from note_sync_snapshot import (SnapshotError, _capture_locked, load_tree, pdf_geometry, remember_lineage,
                                snapshot_id)
from ocr_publish import atomic_json, backup_name, rebind_translations, reserve_backup
from pdf_backend import digest_file, timestamp
from sidecar import SIDECAR_VERSION, locked, notes_path, read_package, write_package
from translation_store import TranslationSource, database


def _stage(pdf):
    return pdf.parent/('.pdfnoter-sync-'+snapshot_id(pdf.name)[:32])


def _hash(path):
    if path.is_symlink():
        raise SnapshotError('同步目标不可为符号链接')
    return digest_file(path) if path.exists() else None


def _install(source, target, before, after):
    current = _hash(target)
    if current==after:
        return
    if current!=before:
        raise SnapshotError('应用同步期间本地文件已更改，已保留双方内容')
    fd,name=tempfile.mkstemp(dir=target.parent,prefix='.pdfnoter-publish-',suffix='.tmp')
    try:
        with os.fdopen(fd,'wb') as out, source.open('rb') as stream:
            shutil.copyfileobj(stream,out,1024*1024)
            out.flush()
            os.fsync(out.fileno())
        if digest_file(name)!=after or _hash(target)!=before:
            raise SnapshotError('替换前文件已发生变化')
        if before is None:
            if os.name=='nt':
                os.rename(name,target)
            else:
                os.link(name,target)
        else:
            os.replace(name,target)
    finally:
        Path(name).unlink(missing_ok=True)


def _complete(pdf, stage, target, lineage_root):
    j=json.loads((stage/'transaction.json').read_bytes())
    old,new=j['old'],target['pdfSha256']
    if j['incoming']!=snapshot_id(target) or _hash(pdf) not in (old,new):
        raise SnapshotError('同步事务的原文已被更换，请保留并检查现有文件')
    side=notes_path(pdf)
    if _hash(side) not in (j['oldNotes'],j['newNotes']):
        raise SnapshotError('笔记在恢复同步时发生了变化')
    oldsrc=TranslationSource(pdf,old or new,target['pageCount'])
    newsrc=TranslationSource(pdf,new,target['pageCount'])
    dbsrc=oldsrc
    if newsrc.database.exists() and old!=new:
        try:
            with database(newsrc):
                dbsrc=newsrc
        except Exception:
            with database(oldsrc):
                pass
    if j['editions'] or target['translations'] or oldsrc.database.exists():
        transaction=database(dbsrc,write=True,create=True)
    else:
        transaction=nullcontext(None)
    with transaction as conn:
        if conn is not None:
            heads=dict(edition_metadata(dbsrc,row) for row in conn.execute('SELECT * FROM variants'))
            before=j['editions']
            after=target['translations']
            if heads!=before:
                # A crash after SQL COMMIT but before journal cleanup also leaves
                # the complete files+editions pair. Verify the committed source and sidecar.
                if heads!=after or _hash(pdf)!=new or _hash(side)!=j['newNotes']:
                    raise SnapshotError('已发布译本在同步期间发生变化')
            if dbsrc.fingerprint!=new:
                rebind_translations(conn,new)
            if heads!=after:
                apply_editions(conn,stage/'incoming',target['translations'],j['editions'],target['pageCount'])
        if old and old!=new:
            record=stage/'backup.json'
            if not record.exists():
                atomic_json(record,dict(backup=str(backup_name(pdf)),old=old))
            data=json.loads(record.read_bytes())
            backup=Path(data['backup'])
            if backup.parent!=pdf.parent or not backup.name.startswith(pdf.stem+'_NoOCR') or data['old']!=old:
                raise SnapshotError('换版备份路径无效')
            reserve_backup(pdf,stage/'before'/'original.pdf',record,data)
        if old!=new:
            _install(stage/'incoming'/'original.pdf',pdf,old,new)
        if j['newNotes']!=j['oldNotes']:
            _install(stage/'notes.new',side,j['oldNotes'],j['newNotes'])
    if lineage_root and target['ocrLineage']:
        remember_lineage(lineage_root,pdf,target['ocrLineage'])
    # Atomic rename makes a crash during bulky staging cleanup harmless.
    retired=stage.with_name(stage.name+'-completed-'+os.urandom(6).hex())
    os.rename(stage,retired)
    shutil.rmtree(retired,ignore_errors=True)
    return target


def recover_apply(pdf, *, lineage_root=None):
    pdf=Path(pdf).absolute()
    stage=_stage(pdf)
    if not stage.exists():
        return None
    if stage.is_symlink():
        raise SnapshotError('无效的本地同步事务')
    target=load_tree(stage/'incoming')
    with locked(notes_path(pdf)):
        if stage.exists():
            return _complete(pdf,stage,target,lineage_root)
    return None


def apply_tree(pdf,tree,expected_sha,expected_snapshot,state_dir,lineage_root,allow_ocr_fork):
    pdf=Path(pdf).absolute()
    if pdf.is_symlink() or not pdf.parent.is_dir():
        raise SnapshotError('目标 PDF 路径无效')
    stage=_stage(pdf)
    recovered=recover_apply(pdf,lineage_root=lineage_root)
    target=load_tree(tree)
    incoming_id=snapshot_id(target)
    if recovered is not None and snapshot_id(recovered)==incoming_id:
        return recovered
    if isinstance(expected_snapshot,dict):
        expected_snapshot=snapshot_id(expected_snapshot)
    before_stat=pdf.stat() if pdf.exists() else None
    geometry=pdf_geometry(pdf) if before_stat else None
    with tempfile.TemporaryDirectory(dir=pdf.parent,prefix='.pdfnoter-sync-prepare-') as tmp:
        work=Path(tmp)/'transaction'
        work.mkdir()
        with locked(notes_path(pdf)):
            if stage.exists():
                raise SnapshotError('另一同步事务正在应用')
            old=None
            localnotes=[]
            history={'cursor':0,'batches':[]}
            editions={}
            revision=0
            side=notes_path(pdf)
            before_notes=_hash(side)
            if before_stat:
                stat=pdf.stat()
                if (before_stat.st_ino,before_stat.st_mtime_ns,before_stat.st_size)!=(stat.st_ino,stat.st_mtime_ns,stat.st_size):
                    raise SnapshotError('目标原文刚刚更改')
                (work/'before').mkdir()
                original=_capture_locked(pdf,work/'before',expected_sha,lineage_root,geometry)
                old=original['pdfSha256']
                if snapshot_id(original)==incoming_id:
                    return target
                if expected_snapshot is not None and snapshot_id(original)!=expected_snapshot:
                    raise SnapshotError('本地笔记在合并后发生了变化，请重新取回')
                localnotes,history,editions=original['annotations'],original['aiHistory'],original['translations']
                if expected_snapshot is None and (localnotes or editions or history!={'cursor':0,'batches':[]}):
                    raise SnapshotError('覆盖已有笔记须确认当前快照')
                if old!=target['pdfSha256']:
                    chain=target['ocrLineage']
                    orig=original['ocrLineage']
                    forward=old in {a for a,b in chain}
                    fork=bool(allow_ocr_fork and expected_snapshot and orig and chain and orig[0][0]==chain[0][0])
                    if not (forward or fork) or geometry!=(target['pageCount'],target['geometrySha256']):
                        raise SnapshotError('拒绝覆盖不属于本次 OCR 换版的 PDF')
                if side.exists():
                    with read_package(side,old,target['pageCount']) as (data,_):
                        revision=data['revision']
            elif (expected_snapshot or expected_sha and expected_sha!=target['pdfSha256'] or side.exists()
                    or Path(str(pdf)+'.translations.db').exists() or pdf.exists()):
                raise SnapshotError('目标缺少原文或已有附属数据，无法安全导入')

            # Remote bytes were independently verified above. Do not hardlink to a mutable user PDF.
            from note_sync_snapshot import _files, _write_jsons
            dest=work/'incoming'
            dest.mkdir()
            for rel,sha in _files(target):
                src=Path(tree)/rel
                dst=dest/rel
                dst.parent.mkdir(exist_ok=True)
                shutil.copyfile(src,dst)
                if digest_file(dst)!=sha:
                    raise SnapshotError('待应用文件校验失败')
            _write_jsons(target,dest)
            after_notes=before_notes
            if (localnotes!=target['annotations'] or history!=target['aiHistory'] or before_notes and old!=target['pdfSha256']):
                record=dict(format='pdf-noter-sidecar',version=SIDECAR_VERSION,revision=revision+1,updatedAt=timestamp(),
                            pdf=dict(sha256=target['pdfSha256'],pageCount=target['pageCount']),
                            annotations=target['annotations'],aiHistory=target['aiHistory'])
                write_package(work/'notes.new',record,{h:dest/'assets'/(h+ext) for h,ext in target['assets'].items()})
                after_notes=digest_file(work/'notes.new')
            atomic_json(work/'transaction.json',dict(incoming=incoming_id,old=old,oldNotes=before_notes,newNotes=after_notes,editions=editions))
            os.rename(work,stage)
            return _complete(pdf,stage,target,lineage_root)
