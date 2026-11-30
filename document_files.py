"""Recoverable operations on a PDF and its adjacent databases."""
from contextlib import ExitStack, closing
import json
import os
from pathlib import Path
import shutil
import sqlite3
import tempfile
import uuid

from sidecar import locked, notes_path


def physical_key(path):
    stat = path.stat()
    return '%x:%x' % (stat.st_dev, stat.st_ino) if stat.st_ino else ''


def members(pdf):
    return [pdf, notes_path(pdf), Path(str(pdf) + '.translations.db')]


def destination(source, value, rename):
    from pdf_backend import ApiError
    if not isinstance(value, str) or not value.strip():
        raise ApiError('请输入 PDF 文件名。')
    path = Path(value)
    if rename:
        if path.name != value:
            raise ApiError('重命名只接受文件名。')
        path = source.with_name(value)
    if not path.is_absolute() or not path.parent.is_dir():
        raise ApiError('请选择已有文件夹中的完整路径。')
    if path.name in ('.','..') or not path.stem.strip():
        raise ApiError('请输入有效的 PDF 文件名。')
    if any(ord(c)<32 or c in '<>:"/\\|?*' for c in path.name) or path.name.endswith((' ', '.')) or path.is_reserved():
        raise ApiError('文件名包含 Windows 不支持的字符或保留名称。')
    if path.suffix.lower() != '.pdf':
        path = path.with_name(path.name + '.pdf')
    return path.parent.resolve() / path.name


def move_new(old, new):
    # On Windows rename fails atomically if the destination already exists.
    if os.name == 'nt':
        os.rename(old, new)
    else:
        os.link(old, new)
        old.unlink()


def recover_one(backend, journal):
    data = json.loads(journal.read_text(encoding='utf8'))
    target = Path(data['target'])
    row = backend.db.execute('SELECT source_path FROM documents WHERE id=?', (data['resultId'],)).fetchone()
    committed = row is not None and row[0] == str(target)
    for old, new, key in reversed(data['moves']):
        old, new = Path(old), Path(new)
        if not committed and new.exists() and physical_key(new) == key:
            if old.exists():
                if old.samefile(new):
                    if os.name == 'nt' and str(old) != str(new):
                        os.rename(new, old)
                    elif os.name != 'nt':
                        new.unlink()
                else:
                    raise OSError('恢复时发现另一个同名文件，请保留两份文件并核对：' + str(old))
            else:
                move_new(new, old)
    stage = data.get('stage')
    if stage:
        stage = Path(stage)
        if stage.parent != target.parent or not stage.name.startswith('.pdfnoter-copy-'):
            raise ValueError('Invalid staging directory')
        for old, _, key in data['moves']:
            item = Path(old)
            if item.parent == stage and item.exists() and physical_key(item) == key:
                item.unlink()
        stage.rmdir()
    journal.unlink()


def recover(backend):
    for journal in (backend.root / 'file-operations').glob('*.json'):
        data = json.loads(journal.read_text(encoding='utf8'))
        with ExitStack() as locks:
            for path in sorted({Path(data['source']),Path(data['target'])}):
                locks.enter_context(locked(notes_path(path)))
            if journal.exists():
                recover_one(backend, journal)


def change(backend, document_id, mode, value, revision, annotations, history, request=None):
    from pdf_backend import ApiError
    try:
        return _change(backend, document_id, mode, value, revision, annotations, history, request)
    except OSError as error:
        raise ApiError('文件操作失败，请检查目标位置、文件占用和磁盘空间：' + str(error),409) from error


def copy_translation_library(source, target):
    from translation_jobs import owner_alive
    from translation_store import RUNNING_STATES, database, release_job
    with closing(sqlite3.connect(str(target))) as copy:
        with database(source) as original:
            # End the identity-check transaction so the online backup can release
            # the source read lock between steps while the translator commits.
            original.commit()
            original.backup(copy, pages=256)
        copy.row_factory = sqlite3.Row
        running = copy.execute("SELECT * FROM jobs WHERE state IN " + RUNNING_STATES).fetchone()
        if running:
            # Progress belongs to this snapshot. The live worker lease belongs to the original.
            with copy:
                release_job(copy, running['id'], 'paused')
        return bool(running and owner_alive(running))


def _change(backend, document_id, mode, value, revision, annotations, history, request=None):
    from pdf_backend import ApiError, timestamp
    from translation_jobs import owner_alive
    from translation_store import RUNNING_STATES, TranslationSource, database
    from sidecar import SIDECAR_VERSION
    row = backend._row(document_id)
    if not row['source_path'] or mode not in ('rename','save-copy'):
        raise ApiError('请先打开本地 PDF。')
    source = backend._source(row)
    rename = mode == 'rename'
    target = destination(source, value, rename)
    case_only = rename and source == target and str(source) != str(target)
    if not case_only and (source == target or (target.exists() and source.samefile(target))):
        return {'unchanged':True}
    with ExitStack() as stack:
        for path in sorted({source,target}):
            stack.enter_context(locked(notes_path(path)))
        backend._check_source(row)
        originals, targets = members(source), members(target)
        if not case_only and (any(os.path.lexists(p) for p in targets) or
                backend.db.execute('SELECT 1 FROM documents WHERE source_path=? COLLATE NOCASE', (str(target),)).fetchone()):
            raise ApiError('目标位置已有 PDF、附属数据或阅读记录，请换一个文件名。', 409)
        current = backend._read_notes(row)
        if type(revision) is not int or revision != current['revision']:
            raise ApiError('批注版本已变化，请先核对磁盘版本后重试。', 409)
        keep_source_open = False
        if rename and originals[2].exists():
            with database(TranslationSource(source,row['fingerprint'],row['page_count'])) as db:
                running = db.execute("SELECT * FROM jobs WHERE state IN " + RUNNING_STATES).fetchone()
                if running and owner_alive(running):
                    raise ApiError('请先暂停当前翻译任务，再操作 PDF 文件。', 409)
        stage = None
        journal = None
        try:
            if rename:
                backend._evict_document(document_id)
                if any(Path(str(originals[2])+suffix).exists() for suffix in ('-wal','-shm','-journal')):
                    raise ApiError('译本库正在使用，请结束相关任务后重试。', 409)
                files = originals
                result_id = document_id
            else:
                backend._validate_annotations(annotations,row['page_count'])
                backend._payload_history({'annotations':annotations,'aiHistory':history},row['page_count'],SIDECAR_VERSION)
                stage = Path(tempfile.mkdtemp(dir=str(target.parent),prefix='.pdfnoter-copy-'))
                files = members(stage / target.name)
                shutil.copy2(source,files[0])
                from pdf_backend import digest_file
                if digest_file(files[0]) != row['fingerprint']:
                    raise ApiError('复制期间 PDF 已变化，请重新打开后重试。',409)
                candidate = dict(row,source_path=str(files[0]))
                backend._write_notes(candidate,annotations,1,timestamp(),ai_history=history)
                if originals[2].exists():
                    keep_source_open = copy_translation_library(
                        TranslationSource(source,row['fingerprint'],row['page_count']), files[2])
                result_id = backend._new_path_id(target)
            moves = [(str(old),str(new),physical_key(old)) for old,new in zip(files,targets) if old.exists()]
            if any(not key for _,_,key in moves):
                raise ApiError('此文件系统无法提供可靠的文件标识。',409)
            folder = backend.root / 'file-operations'
            folder.mkdir(exist_ok=True)
            final = folder / (uuid.uuid4().hex + '.json')
            temp = final.with_suffix('.tmp')
            with temp.open('w',encoding='utf8') as writer:
                json.dump(dict(source=str(source),target=str(target),resultId=result_id,
                               stage=str(stage) if stage else None,moves=moves),writer)
                writer.flush()
                os.fsync(writer.fileno())
            os.replace(temp,final)
            journal = final
            for old,new,_ in moves:
                if case_only:
                    os.rename(old,new)
                else:
                    move_new(old,new)
            def receipt():
                if request:
                    backend.db.execute('INSERT INTO file_receipts VALUES(?,?,?)',(request,document_id,result_id))
                    backend.db.execute('DELETE FROM file_receipts WHERE rowid <= (SELECT max(rowid)-128 FROM file_receipts)')
            if rename:
                with backend.db:
                    receipt()
                    backend.db.execute('UPDATE documents SET name=?,source_path=?,physical_key=? WHERE id=?',
                                       (target.name,str(target),physical_key(target),document_id))
            else:
                stat = target.stat()
                with backend.db:
                    receipt()
                    backend.db.execute('''INSERT INTO documents
                        (id,name,page_count,geometry,revision,updated_at,source_path,fingerprint,sidecar_ready,
                         source_size,source_mtime_ns,physical_key,view_state,card_display_version)
                        VALUES(?,?,?,?,?,?,?,?,1,?,?,?,?,?)''',
                        (result_id,target.name,row['page_count'],row['geometry'],1,timestamp(),str(target),row['fingerprint'],
                         stat.st_size,stat.st_mtime_ns,physical_key(target),row['view_state'],row['card_display_version']))
            result = backend._document(result_id)
            if keep_source_open:
                result['keepSourceOpen'] = True
            return result
        finally:
            if journal:
                recover_one(backend,journal)
            elif stage:
                # This uniquely created directory has not yet been published.
                for p in members(stage / target.name):
                    p.unlink(missing_ok=True)
                stage.rmdir()
