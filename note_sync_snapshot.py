"""Canonical file tree exchanged through Git. Public functions accept only a private staging tree."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from contextvars import ContextVar
import hashlib
import json
import os
from pathlib import Path
import re
import shutil

from note_sync_editions import capture_editions, validate_meta
from pdf_backend import PdfBackend, digest_file, validate_stored_png
from sidecar import SIDECAR_VERSION, empty_ai_history, locked, notes_path, read_package
from translation_store import TranslationSource


class SnapshotError(ValueError):
    pass


PDF_POOL = ThreadPoolExecutor(max_workers=1, thread_name_prefix="sync-pdf")
_reader_pdf_call = ContextVar('sync_reader_pdf_call', default=None)
SHA = re.compile(r'[0-9a-f]{64}\Z')
JSON_LIMIT = 16 * 1024 * 1024


def json_bytes(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False, allow_nan=False).encode('utf-8')


def snapshot_id(value):
    return hashlib.sha256(json_bytes(value)).hexdigest()


def _name(identifier):
    return hashlib.sha256(identifier.encode('utf-8')).hexdigest() + '.json'


def _geometry(path):
    import fitz
    with fitz.open(str(path), filetype='pdf') as pdf:
        if not pdf.is_pdf or pdf.needs_pass or not 0 < len(pdf) <= 100000:
            raise SnapshotError('需要有效且未加密的原 PDF')
        geometry = [[list(p.mediabox),list(p.cropbox),list(p.rect),p.rotation] for p in pdf]
    return len(geometry), snapshot_id(geometry)


def pdf_geometry(path):
    reader_call = _reader_pdf_call.get()
    if reader_call is not None:
        return reader_call(_geometry,path)
    return PDF_POOL.submit(_geometry, path).result()


@contextmanager
def use_pdf_executor(call):
    """Route native work to the backend owning this request for its lifetime."""
    token = _reader_pdf_call.set(call)
    try:
        yield
    finally:
        _reader_pdf_call.reset(token)


class _Validator:
    _validate_annotations = PdfBackend._validate_annotations
    _payload_history = PdfBackend._payload_history
    _validate_package_metadata = PdfBackend._validate_package_metadata
    _package_assets = PdfBackend._package_assets
    _asset_ids = staticmethod(PdfBackend._asset_ids)


def referenced_assets(snapshot):
    return _Validator()._package_assets(snapshot['annotations'], snapshot['aiHistory'])


def _sha(value):
    return isinstance(value,str) and SHA.fullmatch(value)


def validate(snapshot):
    if (set(snapshot) != {'format','pdfSha256','pageCount','geometrySha256','ocrLineage','annotations','aiHistory','assets','translations'}
            or type(snapshot['format']) is not int or snapshot['format'] != 1
            or type(snapshot['pageCount']) is not int or not 0 < snapshot['pageCount'] <= 100000
            or not _sha(snapshot['pdfSha256']) or not _sha(snapshot['geometrySha256'])
            or not isinstance(snapshot['ocrLineage'],list)
            or not isinstance(snapshot['translations'],dict)):
        raise SnapshotError('未知的笔记同步格式或原文标识')
    prev = None
    visited = set()
    for edge in snapshot['ocrLineage']:
        if not isinstance(edge,list) or len(edge)!=2:
            raise SnapshotError('无效的 OCR 换版记录')
        old,new=edge
        if (not _sha(old) or not _sha(new) or old == new or new in visited
                or (prev is not None and prev != old)):
            raise SnapshotError('OCR 换版记录不连续')
        visited.update((old,new))
        prev = new
    if prev and prev != snapshot['pdfSha256']:
        raise SnapshotError('OCR 换版记录与原文不符')
    _Validator()._validate_package_metadata(dict(version=SIDECAR_VERSION, annotations=snapshot['annotations'],
                                                  aiHistory=snapshot['aiHistory']), snapshot['pageCount'])
    if snapshot['assets'] != referenced_assets(snapshot):
        raise SnapshotError('笔记和图片引用清单不匹配')
    if len(json_bytes([snapshot['annotations'],snapshot['aiHistory']])) > JSON_LIMIT:
        raise SnapshotError('笔记超过本地存储上限')
    for key,meta in snapshot['translations'].items():
        validate_meta(key,meta,snapshot['pageCount'])
    return snapshot


def _empty_tree(tree):
    tree = Path(tree)
    if tree.is_symlink() or (tree.exists() and any(p.name != '.git' for p in tree.iterdir())):
        raise SnapshotError('同步需要独占空暂存目录')
    tree.mkdir(parents=True,exist_ok=True)
    return tree


def _read(path, limit=JSON_LIMIT):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > limit:
        raise SnapshotError('同步快照缺少有效的 ' + path.name)
    return json.loads(path.read_bytes())


def _manifest_bytes(snapshot):
    manifest = {k:v for k,v in snapshot.items() if k not in ('annotations','aiHistory')}
    manifest['order'] = [n['id'] for n in snapshot['annotations']]
    return json_bytes(manifest)


def _write_jsons(snapshot, tree, *, packed=False):
    docs = snapshot['annotations']
    if packed:
        # Private, durable resolution queue only. Never accept this file from Git.
        (tree/'queued-notes.json').write_bytes(json_bytes(docs))
    else:
        (tree/'notes').mkdir(exist_ok=True)
        for note in docs:
            (tree/'notes'/_name(note['id'])).write_bytes(json_bytes(note))
    (tree/'ai-history.json').write_bytes(json_bytes(snapshot['aiHistory']))
    (tree/'manifest.json').write_bytes(_manifest_bytes(snapshot))


def git_blob_ids(snapshot, tree):
    """Compare a verified capture with a Git tree without writing any loose JSON files."""
    def blob(data):
        return hashlib.sha1(b'blob %d\0' % len(data) + data).hexdigest()

    ids = {'manifest.json':blob(_manifest_bytes(snapshot)), 'ai-history.json':blob(json_bytes(snapshot['aiHistory']))}
    for note in snapshot['annotations']:
        ids['notes/'+_name(note['id'])] = blob(json_bytes(note))
    for name,_ in _files(snapshot):
        path = tree/name
        digest = hashlib.sha1(b'blob %d\0' % path.stat().st_size)
        with path.open('rb') as stream:
            for block in iter(lambda:stream.read(1024*1024),b''):
                digest.update(block)
        ids[name] = digest.hexdigest()
    return ids


def _files(snapshot):
    yield 'original.pdf',snapshot['pdfSha256']
    for h,ext in snapshot['assets'].items():
        yield 'assets/'+h+ext,h
    for key,meta in snapshot['translations'].items():
        yield 'translations/'+key+'.pdf',meta['sha256']


def _check_asset(path):
    if path.suffix == '.svg':
        from svg_assets import read_vector
        if hashlib.sha256(read_vector(path,restoring=True)).hexdigest()!=path.stem:
            raise SnapshotError('同步 SVG 与已校验的静态内容不符')
    else:
        validate_stored_png(path,PdfBackend.ASSET_PIXEL_LIMIT)


def load_tree(tree, *, records=None, packed=False):
    tree = Path(tree)
    if tree.is_symlink() or not tree.is_dir():
        raise SnapshotError('无效的同步树')
    for name in ('notes','assets','translations'):
        if (tree/name).is_symlink():
            raise SnapshotError('同步树包含链接目录')
    m = _read(tree/'manifest.json', 64*1024*1024)
    ids = m.pop('order')
    if (not isinstance(ids,list) or len(ids)>100000 or
            any(not isinstance(i,str) or not 0<len(i)<=256 for i in ids) or len(set(ids))!=len(ids)):
        raise SnapshotError('批注顺序或标识无效')
    budget = JSON_LIMIT
    m['annotations'] = []
    expected = {'manifest.json','ai-history.json'}
    if packed:
        records={}
        notes = _read(tree/'queued-notes.json')
        expected.add('queued-notes.json')
        if not isinstance(notes,list) or len(notes)!=len(ids):
            raise SnapshotError('待发布合并记录数量不符')
    for index,identifier in enumerate(ids):
        rel = 'notes/'+_name(identifier)
        if packed:
            note=notes[index]
            budget-=len(json_bytes(note))
        elif records is None:
            note = _read(tree/rel,budget)
            budget -= (tree/rel).stat().st_size
            expected.add(rel)
        else:
            raw = records.pop(rel,None)
            if raw is None or len(raw)>budget:
                raise SnapshotError('同步快照缺少有效批注记录')
            budget -= len(raw)
            note = json.loads(raw)
        if not isinstance(note,dict) or note.get('id') != identifier:
            raise SnapshotError('批注标识与清单不符')
        m['annotations'].append(note)
    if records:
        raise SnapshotError('同步树包含未声明的批注记录')
    m['aiHistory'] = _read(tree/'ai-history.json',budget)
    validate(m)
    if len(m['assets'])>10000:
        raise SnapshotError('批注图片数量超过本地限制')
    package_size=len(json_bytes([m['annotations'],m['aiHistory']]))
    for name,digest in _files(m):
        path = tree/name
        if path.is_symlink() or not path.is_file() or digest_file(path)!=digest:
            raise SnapshotError('同步文件缺失或校验失败：'+name)
        expected.add(name)
        if name.startswith('assets/'):
            package_size+=path.stat().st_size
            if package_size>1024**3:
                raise SnapshotError('批注图片与记录累计超过本地 1 GiB 上限')
            _check_asset(path)
        if name.startswith('translations/') and path.stat().st_size!=m['translations'][path.stem]['bytes']:
            raise SnapshotError('译本长度错误')
    if pdf_geometry(tree/'original.pdf') != (m['pageCount'],m['geometrySha256']):
        raise SnapshotError('原 PDF 页数或几何不符')
    for key in m['translations']:
        if pdf_geometry(tree/'translations'/(key+'.pdf'))!=(m['pageCount'],m['geometrySha256']):
            raise SnapshotError('译本页面几何与原 PDF 不符')
    for root,dirs,files in os.walk(tree):
        root = Path(root)
        if root == tree and '.git' in dirs:
            dirs.remove('.git')
        for name in dirs:
            p = root/name
            if p.is_symlink() or root != tree or name not in ('assets','translations','notes'):
                raise SnapshotError('同步树包含未声明目录')
        for name in files:
            if root == tree and name == '.git':
                continue
            if (root/name).relative_to(tree).as_posix() not in expected:
                raise SnapshotError('同步树包含未声明文件')
    return m


def write_tree(snapshot, tree, sources, *, packed=False):
    """Assemble a merged tree by reusing immutable staged files, then verify every digest."""
    validate(snapshot)
    tree = _empty_tree(tree)
    sources = [Path(p) for p in sources]
    for name,digest in _files(snapshot):
        dest = tree/name
        dest.parent.mkdir(exist_ok=True)
        for root in sources:
            p = root/name
            if not p.is_symlink() and p.is_file() and digest_file(p)==digest:
                try:
                    os.link(p,dest)
                except OSError:
                    shutil.copyfile(p,dest)
                break
        else:
            raise SnapshotError('无法取得合并所需的内容：'+name)
    _write_jsons(snapshot,tree,packed=packed)
    return load_tree(tree,packed=packed)


def lineage_path(root, pdf):
    key = hashlib.sha256(os.fsencode(os.path.normcase(str(Path(pdf).resolve())))).hexdigest()
    return Path(root)/'sync-ocr-lineage'/(key+'.json')


def remember_lineage(root, pdf, edges):
    from ocr_publish import atomic_json
    sha=edges[-1][1]
    if not _sha(sha):
        raise SnapshotError('无效的 OCR 换版指纹')
    atomic_json(Path(root)/'sync-ocr-lineage'/'by-content'/(sha+'.json'),edges)
    atomic_json(lineage_path(root,pdf),edges)


def local_lineage(root, pdf, sha):
    if not root:
        return []
    for p in (lineage_path(root,pdf),Path(root)/'sync-ocr-lineage'/'by-content'/(sha+'.json')):
        edges=_read(p) if p.is_file() else []
        if edges and edges[-1][1]==sha:
            return edges
    return []


def capture(pdf, tree, *, expected_sha=None, lineage_root=None, receipt=None, progress=None):
    from note_sync_apply import recover_apply
    recover_apply(pdf,lineage_root=lineage_root)
    pdf = Path(pdf).resolve(strict=True)
    tree = _empty_tree(tree)
    generation=pdf.stat()
    geometry=pdf_geometry(pdf)
    with locked(notes_path(pdf)):
        now=pdf.stat()
        if (generation.st_ino,generation.st_size,generation.st_mtime_ns)!=(now.st_ino,now.st_size,now.st_mtime_ns):
            raise SnapshotError('原文刚刚变化，请重新取快照')
        return _capture_locked(pdf,tree,expected_sha,lineage_root,geometry,receipt,progress)


def _capture_locked(pdf, tree, expected_sha, lineage_root, geometry, receipt=None, progress=None):
    before=pdf.stat()
    staged=tree/'original.pdf'
    if progress:
        with pdf.open('rb') as source, staged.open('xb') as out:
            for block in iter(lambda:source.read(1024*1024),b''):
                out.write(block)
                progress("original",bytes=out.tell(),total=before.st_size)
    else:
        shutil.copyfile(pdf,staged)
    sha=digest_file(staged)
    if expected_sha and expected_sha!=sha:
        raise SnapshotError('本地 PDF SHA-256 已变化')
    pages,geometry=geometry
    m=dict(format=1,pdfSha256=sha,pageCount=pages,geometrySha256=geometry,
           ocrLineage=local_lineage(lineage_root,pdf,sha),annotations=[],aiHistory=empty_ai_history(),assets={},translations={})
    revision=0
    sidecar=notes_path(pdf)
    if receipt is not None:
        receipt['sideHash']=digest_file(sidecar) if sidecar.exists() else None
    if sidecar.exists():
        with read_package(sidecar,sha,pages) as (data,zipfile):
            revision=data['revision']
            history=_Validator()._validate_package_metadata(data,pages)
            m.update(annotations=data['annotations'],aiHistory=history)
            m['assets']=referenced_assets(m)
            for index,(h,ext) in enumerate(m['assets'].items(),1):
                dest=tree/'assets'/(h+ext)
                dest.parent.mkdir(exist_ok=True)
                with zipfile.open('assets/'+h+ext) as src,dest.open('xb') as out:
                    shutil.copyfileobj(src,out,1024*1024)
                if digest_file(dest)!=h:
                    raise SnapshotError('批注图片校验失败')
                _check_asset(dest)
                if progress:
                    progress("assets",items=index,itemTotal=len(m["assets"]))
    if progress:
        progress("editions")
    m['translations']=capture_editions(TranslationSource(pdf,sha,pages),tree)
    after=pdf.stat()
    if (before.st_size,before.st_mtime_ns,before.st_ino)!=(after.st_size,after.st_mtime_ns,after.st_ino):
        raise SnapshotError('制作快照时原文发生了变化')
    validate(m)
    if receipt is None:
        _write_jsons(m,tree)
    else:
        receipt['revision']=revision
    return m


def apply(pdf, tree, *, expected_sha, expected_snapshot=None, state_dir=None, lineage_root=None, allow_ocr_fork=False):
    from note_sync_apply import apply_tree
    return apply_tree(pdf,tree,expected_sha,expected_snapshot,state_dir,lineage_root,allow_ocr_fork)


def refresh_backend(backend,document_id,previous_sha,expected_sha):
    """Rebind one registered path after a verified application, on its MuPDF owner thread."""
    def refresh():
        row=backend._row(document_id)
        path=backend._source(row)
        if row['fingerprint'] not in (previous_sha,expected_sha) or digest_file(path)!=expected_sha:
            raise SnapshotError('文档关联已更改，无法刷新该标签')
        backend._evict_document(document_id)
        geometry=backend._geometry(path)
        st=path.stat()
        with backend.db:
            backend.db.execute('UPDATE documents SET fingerprint=?,page_count=?,geometry=?,source_size=?,source_mtime_ns=?,'
                               'sidecar_ready=? WHERE id=?',(expected_sha,len(geometry),json.dumps(geometry),st.st_size,
                                                             st.st_mtime_ns,int(notes_path(path).exists()),document_id))
        return backend._document(document_id)
    return backend._call(refresh)
