"""Read-only BookxNote v2 import into an unsaved PDF Noter draft.

Format evidence: artifacts/bookx-format-20261030. No Bookx application is run,
source files are never written, and this module never saves a notes sidecar.
"""
import hashlib
import html
from html.parser import HTMLParser
import json
import math
from pathlib import Path, PurePosixPath
import re
import uuid

from pdf_backend import ApiError, RequestCancelled


JSON_LIMIT = 32 * 1024 * 1024
ASSET_LIMIT = 32 * 1024 * 1024
RECORD_LIMIT = 100000
POINT_LIMIT = 300000
NOTEBOOK_LIMIT = 10000
DRAFT_LIMIT = 16 * 1024 * 1024


def _check(cancelled):
    if cancelled():
        raise RequestCancelled()


def _sha(value):
    return hashlib.sha256(value).hexdigest()


def _canonical(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")


def _issue(message, record=None, **extra):
    result = {"message": message, **extra}
    if record is not None:
        # Local numeric ordinal, never source text, file paths, or UUIDs.
        result["recordIndex"] = record
    return result


def _read(path, limit, cancelled):
    _check(cancelled)
    path = Path(path)
    try:
        resolved = path.resolve(strict=True)
        before = path.stat()
        if not path.is_file() or before.st_size > limit:
            raise ApiError("BookxNote 源文件超出大小限制或不是普通文件")
        with path.open("rb") as stream:
            chunks = []
            size = 0
            while True:
                _check(cancelled)
                chunk = stream.read(min(1024 * 1024, limit + 1 - size))
                if not chunk:
                    break
                chunks.append(chunk)
                size += len(chunk)
                if size > limit:
                    raise ApiError("BookxNote 源文件超出大小限制")
        after = path.stat()
        if (before.st_size, before.st_mtime_ns, before.st_ino) != (after.st_size, after.st_mtime_ns, after.st_ino) or path.resolve(strict=True) != resolved:
            raise ApiError("BookxNote 源文件在读取时发生变化，请重新扫描", 409)
    except OSError:
        raise ApiError("无法读取 BookxNote 源文件") from None
    data = b"".join(chunks)
    return data, {"path": str(path), "resolved": str(resolved), "hash": _sha(data),
                  "size": after.st_size, "mtime": after.st_mtime_ns, "inode": after.st_ino, "limit": limit}


def _verify(snapshots, cancelled):
    for expected in snapshots.values():
        try:
            _, current = _read(expected["path"], expected["limit"], cancelled)
        except ApiError:
            raise ApiError("BookxNote 源文件已变化或不可读，请重新扫描", 409) from None
        if current != expected:
            raise ApiError("BookxNote 源文件已变化，请重新扫描后导入", 409)


def _json(data):
    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                raise ValueError("duplicate key")
            result[key] = value
        return result
    try:
        result = json.loads(data.decode("utf-8-sig"), object_pairs_hook=pairs,
                            parse_constant=lambda value: (_ for _ in ()).throw(ValueError(value)))
    except (UnicodeError, ValueError, RecursionError):
        raise ApiError("BookxNote JSON 文件损坏或编码不支持") from None
    if not isinstance(result, dict):
        raise ApiError("BookxNote JSON 顶层必须是对象")
    return result


def _load_json(path, snapshots, cancelled):
    data, stamp = _read(path, JSON_LIMIT, cancelled)
    snapshots[str(path)] = stamp
    return _json(data)


def _inside(root, relative):
    if not isinstance(relative, str) or not relative or "\x00" in relative or ":" in relative:
        raise ApiError("BookxNote 资源路径无效")
    rel = PurePosixPath(relative.replace("\\", "/"))
    if rel.is_absolute() or any(part in ("..", ".") for part in rel.parts):
        raise ApiError("BookxNote 资源路径越出笔记本范围")
    root = Path(root).resolve()
    path = root.joinpath(*rel.parts)
    try:
        path.resolve().relative_to(root)
    except (ValueError, OSError, RuntimeError):
        raise ApiError("BookxNote 资源路径越出笔记本范围") from None
    return path


def _records(markups):
    groups = [markups.get("markups", []), markups.get("unimportant", [])]
    if any(not isinstance(group, list) for group in groups):
        raise ApiError("BookxNote 标注列表格式无效")
    if sum(map(len, groups)) > RECORD_LIMIT:
        raise ApiError("BookxNote 标注数量超过 100000 条限制")
    return groups[0] + groups[1]


def discover(source_path, cancelled=lambda: False):
    """Discover only indexed notebooks; retain private immutable source snapshots."""
    _check(cancelled)
    try:
        root = Path(source_path).expanduser().resolve(strict=True)
    except (OSError, TypeError, ValueError):
        raise ApiError("请选择存在的 BookxNote Notesdata 或笔记本目录") from None
    if not root.is_dir():
        raise ApiError("BookxNote 来源必须是目录")
    if not (root / "manifest.json").is_file() and (root / "notebooks" / "manifest.json").is_file():
        root = (root / "notebooks").resolve()
    snapshots = {}
    manifest = _load_json(root / "manifest.json", snapshots, cancelled)
    issues = []
    notebooks = []
    if "notebooks" in manifest:
        if type(manifest.get("version")) is not int or manifest["version"] != 2:
            raise ApiError("仅支持 BookxNote version 2 笔记本索引")
        index = manifest["notebooks"]
        if not isinstance(index, list) or len(index) > NOTEBOOK_LIMIT:
            raise ApiError("BookxNote 笔记本索引无效或超过 10000 本限制")
        for ordinal, item in enumerate(index):
            _check(cancelled)
            try:
                if not isinstance(item, dict):
                    raise ApiError("BookxNote 笔记本索引项无效")
                notebook = _inside(root, item.get("entry"))
                if not notebook.is_dir():
                    raise ApiError("BookxNote 索引指向的笔记本目录不存在")
                notebooks.append(notebook)
            except ApiError as error:
                issues.append(_issue(str(error), notebookIndex=ordinal))
    elif "res" in manifest:
        notebooks = [root]
    else:
        raise ApiError("未找到受支持的 BookxNote 笔记本索引或资源清单")
    entries = []
    seen_notebooks = set()
    seen_resources = set()
    for notebook in notebooks:
        _check(cancelled)
        if str(notebook.resolve()) in seen_notebooks:
            continue
        seen_notebooks.add(str(notebook.resolve()))
        local = dict(snapshots)
        try:
            resource_manifest = _load_json(_inside(notebook, "manifest.json"), local, cancelled)
            marks = _load_json(_inside(notebook, "markups.json"), local, cancelled)
            if type(marks.get("EpubVersion")) is not int or marks["EpubVersion"] != 2:
                raise ApiError("仅支持 BookxNote EpubVersion 2 标注")
            records = _records(marks)
            resources = resource_manifest.get("res")
            if not isinstance(resources, list) or len(resources) > NOTEBOOK_LIMIT:
                raise ApiError("BookxNote 资源清单无效或超限")
            valid_ids = [r.get("id") for r in resources if isinstance(r, dict)]
            if len(valid_ids) != len(set(str(x) for x in valid_ids)):
                raise ApiError("BookxNote 资源 id 重复，无法可靠关联标注")
            for resource in resources:
                if not isinstance(resource, dict) or type(resource.get("ftype")) is not int or resource["ftype"] != 0:
                    issues.append(_issue("已跳过非 PDF 或类型未知的 BookxNote 资源"))
                    continue
                if type(resource.get("id")) is not int:
                    issues.append(_issue("BookxNote 资源缺少有效 id，已跳过"))
                    continue
                identity = resource.get("uuid")
                if not isinstance(identity, str) or not identity.strip():
                    issues.append(_issue("BookxNote 资源缺少 uuid，无法建立稳定来源，已跳过"))
                    continue
                if identity in seen_resources:
                    issues.append(_issue("BookxNote 资源 uuid 重复，已跳过重复资源"))
                    continue
                seen_resources.add(identity)
                refpath = resource.get("refpath")
                pdf_path = ""
                if isinstance(refpath, str) and refpath and "\x00" not in refpath:
                    candidate = Path(refpath).expanduser()
                    if not candidate.is_absolute():
                        candidate = notebook / candidate
                    try:
                        pdf_path = str(candidate.resolve())
                    except (OSError, ValueError, RuntimeError):
                        pass
                name = resource.get("name") or marks.get("title") or "BookxNote PDF"
                if not isinstance(name, str):
                    name = "BookxNote PDF"
                entries.append({"id": uuid.uuid4().hex, "name": name[:512], "pdfPath": pdf_path,
                                "_notebook": str(notebook), "_resource": resource,
                                "_records": [r for r in records if isinstance(r, dict) and r.get("docid") == resource["id"]],
                                "_snapshots": local, "_scalingratio": marks.get("scalingratio")})
            bad = sum(not isinstance(r, dict) or r.get("docid") not in valid_ids for r in records)
            if bad:
                issues.append(_issue("有 %d 条标注无法关联到本笔记本资源，已跳过" % bad))
        except ApiError as error:
            if error.status == 409:
                raise
            issues.append(_issue(str(error)))
    _verify(snapshots, cancelled)
    for entry in entries:
        _verify(entry["_snapshots"], cancelled)
    return {"entries": entries, "issues": issues}


def _number(value):
    try:
        return type(value) in (int, float) and math.isfinite(value)
    except OverflowError:
        return False


def _color(value, default="#00599d"):
    if value is None:
        return default
    if not isinstance(value, str) or not re.fullmatch(r"(?:[a-fA-F0-9]{8}|#[a-fA-F0-9]{6})", value):
        raise ApiError("BookxNote 颜色格式无效")
    # The native loader uses QString::toUInt(16) -> QColor::fromRgb(uint).
    return "#" + value[-6:].lower()


class _PlainHTML(HTMLParser):
    # Preserve inert document structure; the frontend still runs the canonical
    # LeafNote rich-text sanitization before accepting the draft.
    ALLOWED = frozenset("p div span br strong b em i u s del blockquote pre code ul ol li table thead tbody tfoot tr td th h1 h2 h3 h4 h5 h6 a hr sup sub".split())
    BLOCKED = frozenset("script style iframe object template svg math video audio picture".split())
    MEDIA = frozenset("img embed source link meta base input button form".split())

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts = []
        self.html_parts = []
        self.blocked = 0
        self.dropped = False

    def handle_starttag(self, tag, attrs):
        if tag in self.BLOCKED:
            self.blocked += 1
            self.dropped = True
        elif tag in self.MEDIA:
            self.dropped = True
        if self.blocked or tag not in self.ALLOWED:
            return
        safe_attrs = []
        for key, value in attrs:
            if value is None:
                continue
            if key == "href" and tag == "a" and re.match(r"^(?:https?://|mailto:|#)", value, re.I):
                safe_attrs.append((key, value))
            elif key == "title":
                safe_attrs.append((key, value))
            elif key in ("colspan", "rowspan") and tag in ("td", "th") and value.isdigit() and 1 <= int(value) <= 100:
                safe_attrs.append((key, value))
        self.html_parts.append("<" + tag + "".join(' %s="%s"' % (key, html.escape(value, quote=True)) for key, value in safe_attrs) + ">")
        if tag in ("p", "div", "br", "li", "tr", "h1", "h2", "h3"):
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag in self.BLOCKED and self.blocked:
            self.blocked -= 1
            return
        if self.blocked or tag not in self.ALLOWED:
            return
        if tag not in ("br", "hr"):
            self.html_parts.append("</" + tag + ">")
        if tag in ("p", "div", "li", "tr"):
            self.parts.append("\n")

    def handle_data(self, data):
        if not self.blocked:
            self.parts.append(data)
            self.html_parts.append(html.escape(data))


def _representations(value, issues, index):
    if value is None:
        return "", ""
    if not isinstance(value, str):
        raise ApiError("BookxNote 正文必须是文本")
    if len(value.encode("utf-8")) > 1024 * 1024:
        raise ApiError("BookxNote 单条正文超过 1 MiB 限制")
    value = value.replace("\r\n", "\n").replace("\r", "\n")
    html_tags = _PlainHTML.ALLOWED | _PlainHTML.BLOCKED | _PlainHTML.MEDIA | {"html", "body"}
    if re.search(r"</?(?:" + "|".join(sorted(html_tags)) + r")\b", value, re.I):
        parser = _PlainHTML()
        parser.feed(value)
        plain = re.sub(r"\n{3,}", "\n\n", "".join(parser.parts)).strip()
        if parser.dropped:
            issues.append(_issue("HTML 正文的活动内容、外部媒体或内嵌图片未导入；普通富文本结构已保留", index))
        return plain, "".join(parser.html_parts)
    return value, "<p>" + html.escape(value).replace("\n", "<br>") + "</p>" if value else ""


def _text(value, issues, index):
    return _representations(value, issues, index)[0]


def _geometry(page, *, vertical_only=False):
    width, height, rotation = page.get("width"), page.get("height"), page.get("rotation", 0)
    if not all(_number(x) and x > 0 for x in (width, height)) or rotation not in (0, 90, 180, 270):
        raise ApiError("PDF 页面尺寸或旋转信息无效")
    crop = page.get("cropbox")
    if not isinstance(crop, (list, tuple)) or len(crop) != 4 or not all(_number(x) for x in crop):
        raise ApiError("PDF 缺少裁剪框证据，未导入页面图形；请重新读取页面几何")
    # Real cropped-page text matches establish that unrotated BookxNote
    # coordinates already use the visible crop's local origin. Do not apply
    # the PDF crop offset again. Rotated cropped sources remain unverified.
    if rotation and (abs(crop[0]) > .001 or abs(crop[1]) > .001):
        raise ApiError("旋转且非零 PDF 裁剪偏移的 BookxNote 坐标尚未验证，已跳过页面图形")
    unrotated_width, unrotated_height = (height, width) if rotation in (90, 270) else (width, height)

    def point(x, y):
        if not _number(x) or not _number(y):
            raise ApiError("BookxNote 坐标不是有限数值")
        if rotation == 90:
            x, y = unrotated_height - y, x
        elif rotation == 180:
            x, y = unrotated_width - x, unrotated_height - y
        elif rotation == 270:
            x, y = y, unrotated_width - x
        x, y = x / width, y / height
        if not -.0001 <= y <= 1.0001 or (not vertical_only and not -.0001 <= x <= 1.0001):
            raise ApiError("BookxNote 标注坐标超出 PDF 页面，未猜测缩放或裁剪")
        return [max(0.0, min(1.0, x)), max(0.0, min(1.0, y))]

    def rect(values, xywh=False):
        if not isinstance(values, (list, tuple)) or len(values) != 4 or not all(_number(v) for v in values):
            raise ApiError("BookxNote 矩形格式无效")
        x, y, a, b = values
        if xywh:
            if a <= 0 or b <= 0:
                raise ApiError("BookxNote 文本矩形尺寸无效")
            a, b = x + a, y + b
        corners = [point(x, y), point(a, b), point(x, b), point(a, y)]
        x0, y0 = min(p[0] for p in corners), min(p[1] for p in corners)
        return [x0, y0, max(p[0] for p in corners) - x0, max(p[1] for p in corners) - y0]
    return point, rect


def _width(value):
    if not _number(value) or not 0 < value <= 100:
        raise ApiError("BookxNote 笔画宽度必须在 0 到 100 页点之间")
    return value


def convert(entry, document, backend, cancelled=lambda: False):
    """Convert one discovered resource; return a draft only after source recheck."""
    _check(cancelled)
    snapshots = dict(entry["_snapshots"])
    _verify(snapshots, cancelled)
    notebook = Path(entry["_notebook"])
    resource = entry["_resource"]
    namespace = _sha(resource["uuid"].encode("utf-8"))
    pages = document.get("pages", [])
    if not isinstance(pages, list) or len(pages) != document.get("pageCount"):
        raise ApiError("PDF 页面几何不完整")
    annotations, issues = [], []
    output_bytes = 2
    seen = set()
    if entry.get("_scalingratio") is not None:
        issues.append(_issue("来源含 scalingratio；其保存语义未验证，采用已核验的页面点坐标，越界图形将明确跳过"))
    if any(p.get("rotation", 0) for p in pages):
        issues.append(_issue("旋转页面使用已测试的 PDF 旋转变换；BookxNote 真实旋转样本尚未验证"))

    def append(note):
        nonlocal output_bytes
        _check(cancelled)
        output_bytes += len(_canonical(note)) + 1
        if output_bytes > DRAFT_LIMIT:
            raise ApiError("BookxNote 转换结果超过 16 MiB 草稿限制，请缩小来源范围", 413)
        annotations.append(note)

    def asset_bytes(relative):
        if not isinstance(relative, str) or PurePosixPath(relative.replace("\\", "/")).is_absolute():
            raise ApiError("BookxNote 资源路径无效")
        path = _inside(notebook, "imgfiles/" + relative.replace("\\", "/"))
        data, stamp = _read(path, ASSET_LIMIT, cancelled)
        old = snapshots.get(str(path))
        if old is not None and old != stamp:
            raise ApiError("BookxNote 资源在导入时发生变化", 409)
        snapshots[str(path)] = stamp
        return data, stamp["hash"]

    def upload(data):
        _check(cancelled)
        path = backend.new_temp(".bookx-image")
        try:
            path.write_bytes(data)
            try:
                result = backend.add_asset(path)
            except ApiError as error:
                if error.status == 409:
                    raise
                raise ApiError("BookxNote 图片无法解码或超过目标图片大小限制") from None
            _check(cancelled)
            return result["id"]
        finally:
            path.unlink(missing_ok=True)

    for index, record in enumerate(entry["_records"]):
        _check(cancelled)
        page_index = record.get("page")
        if type(page_index) is not int or not 0 <= page_index < len(pages):
            issues.append(_issue("标注页码超出目标 PDF，已跳过", index))
            continue
        identity = record.get("uuid")
        if not isinstance(identity, str) or not identity:
            identity = record.get("id")
            if type(identity) is not int:
                issues.append(_issue("标注没有 uuid 或有效 id，已跳过", index))
                continue
            identity = str(identity)
        record_key = _sha(identity.encode("utf-8"))
        if record_key in seen:
            issues.append(_issue("来源标注标识重复，已跳过重复记录", index))
            continue
        seen.add(record_key)
        dependencies, assets = {}, {}
        for field in ("imgfile", "hwdata"):
            if record.get(field):
                try:
                    data, digest = asset_bytes(record[field])
                    assets[field] = data
                    dependencies[field] = digest
                except ApiError as error:
                    if error.status == 409:
                        raise
                    issues.append(_issue(str(error) + "；该引用资源未导入", index, field=field))
                    dependencies[field] = "unavailable"
        try:
            source_hash = _sha(_canonical({"record": record, "assets": dependencies}))
        except (ValueError, TypeError, RecursionError):
            issues.append(_issue("标注含无效 JSON 数据，已跳过", index))
            continue

        def make(kind, role, suffix=""):
            source = {"provider": "bookxnote", "document": namespace, "record": record_key, "role": role, "hash": source_hash}
            return {"id": "bookx-" + _sha(_canonical([namespace, record_key, role, suffix])), "type": kind,
                    "pageIndex": page_index, "style": "light", "importSource": source}

        typ = record.get("type")
        try:
            body, body_html = _representations(record.get("content"), issues, index)
            if typ == 11:
                original, original_html = _representations(record.get("originaltext"), issues, index)
                body = original + ("\n\n" if original and body else "") + body
                body_html = original_html + body_html
            if body.strip():
                note = make("text", "body")
                y = 0
                try:
                    # A body needs only its vertical anchor; BookxNote allows
                    # typewriter boxes to extend into the horizontal margin.
                    _, body_rect = _geometry(pages[page_index], vertical_only=True)
                    if typ == 5:
                        values = [body_rect(r, xywh=True)[1] for block in record.get("textblocks", [])
                                  if isinstance(block, dict) for r in block.get("rects", [])]
                        if not values:
                            raise ApiError("正文没有可验证的文本定位框")
                        y = min(values) * pages[page_index]["height"]
                    else:
                        values = record.get("rect")
                        if typ == 1 and isinstance(values, list) and values and len(values) % 4 == 0:
                            y = min(body_rect(values[o:o + 4])[1] for o in range(0, len(values), 4)) * pages[page_index]["height"]
                        else:
                            y = body_rect(values)[1] * pages[page_index]["height"]
                except (ApiError, TypeError, ValueError):
                    issues.append(_issue("正文定位坐标未验证或无效，已保留正文并置于页面顶部", index))
                note.update(position={"x": 30, "y": y}, comment=body, commentSource="", commentHtml=body_html)
                if typ == 11:
                    note["textColor"] = _color(record.get("linecolor"))
                append(note)
        except (ApiError, TypeError) as error:
            if isinstance(error, ApiError) and error.status in (409, 413):
                raise
            issues.append(_issue(str(error) if isinstance(error, ApiError) else "正文定位格式无效，已跳过正文", index))
        if typ == 11:
            if not record.get("originaltext") and not record.get("content"):
                issues.append(_issue("打字机标注正文为空，已跳过", index))
            continue
        if type(typ) is not int or typ not in (1, 2, 3, 5, 10, 13):
            issues.append(_issue("尚不支持此 BookxNote 标注类型，正文以外的内容未导入", index))
            continue
        try:
            point, rect = _geometry(pages[page_index])
            color = _color(record.get("fillcolor" if typ == 5 else "linecolor"))
            if typ == 5:
                blocks = record.get("textblocks")
                if not isinstance(blocks, list) or not blocks:
                    raise ApiError("文本高亮缺少 textblocks")
                rectangles = []
                for block in blocks:
                    if not isinstance(block, dict) or not isinstance(block.get("rects"), list):
                        raise ApiError("文本高亮矩形列表无效")
                    rectangles.extend(rect(r, xywh=True) for r in block["rects"])
                if not rectangles or len(rectangles) > 10000:
                    raise ApiError("文本高亮矩形为空或超过 10000 个限制")
                styles = (["underline"] if record.get("underline") is True else []) + (["wave"] if record.get("squiggly") is True else [])
                for style in styles or ["light"]:
                    note = make("highlight", "mark", style)
                    note.update(style=style, rects=rectangles, color=color, quote=_text(record.get("originaltext"), issues, index))
                    append(note)
            elif typ == 2:
                bounds = rect(record.get("rect"))
                if bounds[2] <= 0 or bounds[3] <= 0:
                    raise ApiError("矩形区域没有可见面积")
                note = make("region", "mark")
                note.update(rects=[bounds], color=color, style="outline")
                append(note)
                if any("corner" in key.lower() for key in record):
                    issues.append(_issue("矩形角点或圆角属性已降级为普通矩形区域", index))
            elif typ in (3, 13):
                if "imgfile" not in assets:
                    raise ApiError("图片资源缺失，无法保真导入该图形")
                bounds = rect(record.get("rect"))
                if bounds[2] <= 0 or bounds[3] <= 0:
                    raise ApiError("图片矩形没有可见面积")
                note = make("image", "image")
                note.update(rects=[bounds], assetId=upload(assets["imgfile"]), surface="pdf")
                append(note)
                if typ == 3:
                    issues.append(_issue("圆形标注已保留为源 PNG 图片，不能继续按原生圆形编辑", index))
            else:
                strokes = []
                if typ == 1:
                    values = record.get("rect")
                    # Native LineObject loader 0x1403c1a90 advances its JSON
                    # array index by four: one object may contain many lines.
                    if not isinstance(values, list) or not values or len(values) % 4 or len(values) > 40000:
                        raise ApiError("BookxNote 线段坐标必须按四项分组且不超过 10000 段")
                    for offset in range(0, len(values), 4):
                        segment = values[offset:offset + 4]
                        rect(segment)
                        strokes.append({"points": [point(segment[0], segment[1]), point(segment[2], segment[3])],
                                        "width": _width(record.get("linewidth", 1)), "color": color})
                    if record.get("linearrow") or record.get("highlighter"):
                        issues.append(_issue("线段已转为固定宽度笔画；箭头或荧光笔外观未保留", index))
                else:
                    if "hwdata" not in assets:
                        raise ApiError("手写点资源缺失，已跳过手写标注")
                    source_strokes = _json(assets["hwdata"]).get("strokes")
                    if not isinstance(source_strokes, list) or not source_strokes or len(source_strokes) > 10000:
                        raise ApiError("手写 strokes 数据无效或超限")
                    point_count = 0
                    for stroke in source_strokes:
                        _check(cancelled)
                        if not isinstance(stroke, dict) or not isinstance(stroke.get("points"), str):
                            raise ApiError("手写点串格式无效")
                        tokens = stroke["points"].split()
                        point_count += len(tokens)
                        if not tokens or point_count > POINT_LIMIT:
                            raise ApiError("单条手写标注超过 300000 点限制或没有点")
                        points = []
                        for offset, token in enumerate(tokens):
                            if offset % 1024 == 0:
                                _check(cancelled)
                            try:
                                parts = [float(v) for v in token.split(",")]
                            except ValueError:
                                raise ApiError("手写点串包含非数字") from None
                            if len(parts) != 4 or not all(math.isfinite(v) for v in parts):
                                raise ApiError("手写点必须包含四个有限数值")
                            current = point(parts[0], parts[1])
                            if not points or current != points[-1]:
                                points.append(current)
                        strokes.append({"points": points, "width": _width(stroke.get("width")), "color": _color(stroke.get("color"), color)})
                    issues.append(_issue("手写已转为固定宽度笔画；原始压力及输入阶段未参与渲染", index))
                all_points = [p for stroke in strokes for p in stroke["points"]]
                x0, y0 = min(p[0] for p in all_points), min(p[1] for p in all_points)
                bounds = [x0, y0, max(p[0] for p in all_points) - x0, max(p[1] for p in all_points) - y0]
                if bounds[2] == 0 and bounds[3] == 0:
                    # A single ink dot is representable as a short round-capped stroke.
                    p = all_points[0]
                    dx = min(strokes[0]["width"] / pages[page_index]["width"], .001)
                    target = [p[0] + dx if p[0] + dx <= 1 else p[0] - dx, p[1]]
                    strokes[0]["points"].append(target)
                    bounds = [min(p[0], target[0]), p[1], dx, 0]
                    issues.append(_issue("单点笔迹已降级为短圆头笔画", index))
                note = make("ink", "ink")
                note.update(rects=[bounds], strokes=strokes, color=color)
                append(note)
        except ApiError as error:
            if error.status in (409, 413):
                raise
            issues.append(_issue(str(error), index))
        except (ValueError, TypeError, KeyError, OverflowError):
            issues.append(_issue("标注或资源结构无效，页面图形未导入", index))
    _verify(snapshots, cancelled)
    _check(cancelled)
    return {"annotations": annotations, "issues": issues}
