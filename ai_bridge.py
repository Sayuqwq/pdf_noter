"""Capability-bound MCP operations on the portable reader's live sessions."""
import base64
from collections import OrderedDict
from hashlib import sha256
import hmac
import json
import math
import re
import threading
import time
import uuid

from ai_tools import BY_NAME
from ai_note_samples import select_examples
from pdf_backend import ApiError


def ai_ticket(owner_token, role):
    if role not in ("window", "client") or not owner_token:
        raise ValueError("Invalid AI bridge role")
    return hmac.new(owner_token.encode(), ("pdf-noter-ai:" + role).encode(), sha256).hexdigest()


def validate(value, schema, name="arguments"):
    """Validate exactly the small JSON Schema vocabulary published by this bridge."""
    if "oneOf" in schema:
        for choice in schema["oneOf"]:
            try:
                validate(value, choice, name)
                return
            except ApiError:
                continue
        raise ApiError(name + " does not match any permitted form")
    if "enum" in schema and value not in schema["enum"]:
        raise ApiError(name + " has an unsupported value")
    kind = schema.get("type")
    valid = True
    if kind == "object":
        valid = isinstance(value, dict)
        if valid:
            props = schema["properties"]
            valid = set(schema["required"]) <= set(value) <= set(props)
            if valid:
                for key, field in value.items():
                    validate(field, props[key], name + "." + key)
    elif kind == "array":
        valid = isinstance(value, list) and schema.get("minItems", 0) <= len(value) <= schema.get("maxItems", 10000)
        if valid:
            for i, field in enumerate(value):
                validate(field, schema["items"], "%s[%d]" % (name, i))
    elif kind == "string":
        valid = isinstance(value, str) and schema.get("minLength", 0) <= len(value) <= schema.get("maxLength", 100000)
        valid = valid and ("pattern" not in schema or re.fullmatch(schema["pattern"], value) is not None)
    elif kind == "boolean":
        valid = type(value) is bool
    elif kind in ("integer", "number"):
        valid = type(value) is int if kind == "integer" else type(value) in (float, int)
        valid = valid and abs(value) < 1e100 and math.isfinite(value)
        valid = valid and schema.get("minimum", -math.inf) <= value <= schema.get("maximum", math.inf)
    if not valid:
        raise ApiError(name + " is invalid (check the tool schema)")


class WindowMailbox:
    """Deliver each request at most once. Lost replies require explicit batch_status."""
    def __init__(self):
        self.condition = threading.Condition()
        self.calls = OrderedDict()
        self.closed = False

    def close(self):
        with self.condition:
            self.closed = True
            self.condition.notify_all()

    def request(self, name, args, timeout=15):
        ident = uuid.uuid4().hex
        with self.condition:
            if self.closed or len(self.calls) >= 24:
                raise ApiError("阅读器正忙或已经关闭。", 503)
            call = {"id":ident, "name":name, "arguments":args}
            entry = self.calls[ident] = {"request":call}
            self.condition.notify_all()
            try:
                self.condition.wait_for(lambda: self.closed or "answer" in entry, timeout)
                if "answer" not in entry:
                    raise ApiError("阅读器窗口未返回结果。涉及写入时请查询 batch_status。", 503)
                answer = entry["answer"]
                if "error" in answer:
                    raise ApiError(str(answer["error"])[:3000], 409)
                return answer["result"]
            finally:
                self.calls.pop(ident, None)

    def next(self):
        with self.condition:
            self.condition.wait_for(lambda: self.closed or any("request" in item for item in self.calls.values()), 12)
            if self.closed:
                raise ApiError("阅读器正在关闭。", 503)
            for item in self.calls.values():
                if "request" in item:
                    return {"request":item.pop("request")}
            return {"request":None}

    def result(self, body):
        if (type(body.get("id")) is not str or
                set(body) not in ({"token","id","result"}, {"token","id","error"})):
            raise ApiError("Invalid window response")
        with self.condition:
            entry = self.calls.get(body["id"])
            if entry is not None and "request" not in entry and "answer" not in entry:
                entry["answer"] = body
                self.condition.notify_all()
            return {"ok":True}


def outline_paths(items):
    parents = []
    for item in items:
        while parents and parents[-1]["level"] >= item["level"]:
            parents.pop()
        parents.append(item)
        yield dict(item, path=" / ".join(p["title"] for p in parents))


def resolve_scope(start, end, count, outline, search):
    def heading_position(item):
        index = item.get("pageIndex")
        if index is None:
            raise ApiError("该目录项没有内部 PDF 目标：" + item["path"])
        if item.get("precision") == "position":
            return {"pageIndex":index, "y":item["target"]["y"]}
        hits = search(index, item["title"])
        if len(hits) == 1 and hits[0]["rects"]:
            return {"pageIndex":index, "y":max(0, min(1, hits[0]["rects"][0][1]))}
        raise ApiError("目录项缺少可靠的页内坐标。请核对第 %d 页后用 page/y 指定边界。%s" % (index + 1, item["path"]))

    def endpoint(bound, final):
        if "page" in bound:
            if not 1 <= bound["page"] <= count:
                raise ApiError("范围页码超出 PDF")
            return {"pageIndex":bound["page"]-1,"y":bound.get("y", 1 if final else 0)}, "第 %d 页" % bound["page"]
        if "sectionId" in bound:
            matches = [i for i, item in enumerate(outline) if item["id"] == bound["sectionId"]]
        else:
            matches = [i for i, item in enumerate(outline) if bound["section"] in (item["title"], item["path"])]
        if len(matches) != 1:
            candidates = [{"id":outline[i]["id"], "path":outline[i]["path"], "pageIndex":outline[i]["pageIndex"]} for i in matches[:12]]
            raise ApiError("目录名称未唯一匹配。请从 get_outline 选择 sectionId。候选：" + json.dumps(candidates,ensure_ascii=False))
        i = matches[0]
        item = outline[i]
        if item.get("pageIndex") is None:
            raise ApiError("目录项没有内部目标：" + item["path"])
        if not final:
            return heading_position(item), item["path"]
        for next_item in outline[i+1:]:
            if next_item["level"] <= item["level"]:
                return heading_position(next_item), item["path"]
        return {"pageIndex":count-1, "y":1}, item["path"]

    first, first_name = endpoint(start, False)
    last, last_name = endpoint(end, True)
    # Page bottoms and the next page's top are the same logical boundary.
    if first["pageIndex"] + first["y"] >= last["pageIndex"] + last["y"]:
        raise ApiError("笔记范围为空或起止顺序相反。")
    label = first_name if first_name == last_name else first_name + " 至 " + last_name
    return {"start":first,"end":last,"label":label[:240]}


class AiBridge:
    def __init__(self, backend, web_root, owner_token=None, translations=None):
        self.backend = backend
        self.translations = translations
        self.web_root = web_root
        self.mailbox = WindowMailbox()
        self.keys = {role:ai_ticket(owner_token, role) for role in ("window","client")} if owner_token else {}
        self.native_slot = threading.Lock()
        self.setup = None

    def close(self):
        self.mailbox.close()

    def route(self, action, body):
        role = "client" if action == "call" else "window"
        key, token = self.keys.get(role), body.get("token")
        if not key or not isinstance(token, str) or not token.isascii() or not hmac.compare_digest(key, token):
            raise ApiError("Invalid AI bridge capability", 403)
        if action == "window/next" and set(body) == {"token"}:
            return self.mailbox.next()
        if action == "window/result":
            return self.mailbox.result(body)
        fields = {"token","name","arguments"}
        if body.get("name") == "complete_setup":
            fields.add("connection")
        if action != "call" or set(body) != fields:
            raise ApiError("Invalid AI bridge request")
        name = body["name"]
        if not isinstance(name, str) or name not in BY_NAME:
            raise ApiError("Unknown AI tool")
        args = body["arguments"]
        validate(args, BY_NAME[name]["inputSchema"])
        if name == "complete_setup":
            return self.setup.complete(args["challenge"], body["connection"])
        return self.call(name, args)

    def session(self, handle):
        result = self.mailbox.request("resolve_document", {"handle":handle})
        if not isinstance(result, dict) or not re.fullmatch("[a-f0-9]{64}", str(result.get("documentId", ""))):
            raise ApiError("目标 PDF 已关闭。", 409)
        if type(result.get("pageCount")) is not int or result["pageCount"] < 1:
            raise ApiError("文档尚未就绪。", 409)
        return result["documentId"], result["pageCount"]

    def live_examples(self, handle, limit, lecture=False):
        def fetch(offset):
            args = {"handle":handle, "offset":offset}
            if lecture:
                args["noteStyle"] = "lecture"
            return self.mailbox.request("style_candidates", args)

        first = fetch(0)
        def records():
            page = first
            while True:
                yield from page["notes"]
                if page["nextOffset"] is None:
                    return
                page = fetch(page["nextOffset"])
        return first["name"], select_examples(records(), limit, lecture=lecture, include_ai=True)

    def setup_window(self, action, body):
        if action in ("status", "prompt", "skip") and not body:
            return {"status": self.setup.state, "prompt": self.setup.prompt,
                    "skip": self.setup.skip}[action]()
        if action != "style" or set(body) != {"style", "referenceId"}:
            raise ApiError("无效的配置操作。")
        style, ref = body["style"], body["referenceId"]
        if not isinstance(style, str) or len(style) > 2400:
            raise ApiError("请将风格说明限制在 2400 个字符以内。")
        current = self.setup.state()["reference"]
        if ref is None:
            current = None
        elif not current or ref != current["id"]:
            docs = self.mailbox.request("list_open_documents", {})["documents"]
            target = next((d for d in docs if d["documentId"] == ref), None)
            if not target:
                raise ApiError("请选择已打开的样本 PDF。", 409)
            current = {"id": ref, "name": target["name"]}
        self.setup.save(style=style.strip(), reference=current)
        return self.setup.state()

    def note_references(self, args):
        saved = self.setup.state() if self.setup else {}
        explicit = any(key in args for key in ("noteStyle", "styleInstructions", "styleReferenceHandle"))
        style = args.get("styleInstructions", "").strip() if explicit else saved.get("style", "")
        lecture = args.get("noteStyle") == "lecture"
        handle = args.get("styleReferenceHandle")
        saved_ref = None if explicit else saved.get("reference")
        sources, unavailable = [], []
        if saved_ref:
            opened = self.mailbox.request("list_open_documents", {})["documents"]
            handle = next((d["handle"] for d in opened if d["documentId"] == saved_ref["id"]), None)
            if not handle:
                unavailable.append({"name": saved_ref["name"], "reason": "请打开选定的样本 PDF，或为本次任务指定风格。"})
        if handle:
            identity = self.session(handle)
            name, examples = self.live_examples(handle, 6 if lecture else 3, lecture=lecture)
            if self.session(handle) != identity:
                raise ApiError("样本 PDF 已关闭，请重新选择。", 409)
            if examples:
                sources.append({"role":"user","name":name,"examples":examples})
            else:
                unavailable.append({"name":name,"reason":"样本没有可用的文字批注。"})
        return {"mode":"lecture" if lecture else "user", "instructions":style, "sources":sources,
                "unavailable":unavailable, "requiresStyle":not (style or lecture or sources)}

    def call(self, name, args):
        if name in {"begin_batch", "stage_batch", "stage_image", "commit_batch", "step_ai_history", "translate_pdf"} and getattr(self, "sync_locked", None):
            handle = args.get("handle")
            if handle and self.sync_locked(self.session(handle)[0]):
                raise ApiError("此笔记有同步冲突，请先完成合并。", 423)
        if name == "get_setup_guide":
            return self.setup.guide()
        if name == "get_note_guide" and "handle" not in args:
            return {"guide":(self.web_root / "AI_NOTE_GUIDE.zh-CN.md").read_text(encoding="utf-8"),
                    "noteReferences":self.note_references(args)}
        if name == "list_open_documents":
            docs = self.mailbox.request(name, {})["documents"]
            return {"documents":[{k:doc[k] for k in ("handle","name","pageCount","active","currentPage") if k in doc} for doc in docs]}
        if name in ("get_notes", "commit_batch","batch_status","cancel_batch",
                    "stage_image","read_note_body","read_ink_path","get_ai_versions","step_ai_history"):
            return self.mailbox.request(name, args)
        handle = args["handle"]
        document, count = self.session(handle)
        if name == "read_note_image":
            asset = self.mailbox.request("resolve_note_asset", args)
            path = self.backend.asset_path(asset["id"], ".svg" if args.get("vector") else ".png")
            offset = args.get("offset", 0)
            with path.open("rb") as stream:
                size = path.stat().st_size
                if offset > size:
                    raise ApiError("图片读取偏移超出文件。")
                stream.seek(offset)
                part = stream.read(384 * 1024)
            if self.session(handle) != (document, count):
                raise ApiError("目标 PDF 已关闭。", 409)
            return {"data":base64.b64encode(part).decode("ascii"), "mimeType":asset["mimeType"],
                    "size":size,"nextOffset":offset+len(part) if offset+len(part)<size else None}
        if name == "translate_pdf":
            if not self.translations:
                raise ApiError("翻译服务尚未就绪。", 503)
            result = self.translations.command(document, args)
            if self.session(handle) != (document, count):
                raise ApiError("目标 PDF 已关闭。", 409)
            return result
        if not self.native_slot.acquire(blocking=False):
            raise ApiError("正在处理其他 AI 原文读取，请稍后重试。", 429)
        try:
            result = self.prepare(name, args, document, count)
        finally:
            self.native_slot.release()
        if self.session(handle) != (document,count):
            raise ApiError("目标 PDF 已关闭。", 409)
        if name in ("begin_batch","stage_batch"):
            return self.mailbox.request(name, result)
        return result

    def prepare(self, name, args, doc, count):
        def search(index, query):
            return self.backend.search_page(doc, index, query, for_annotation=True)
        if name == "get_outline":
            return {"items":list(outline_paths(self.backend.outline(doc)["items"]))}
        if name == "get_note_guide":
            return {"guide":(self.web_root / "AI_NOTE_GUIDE.zh-CN.md").read_text(encoding="utf-8"),
                    "noteReferences":self.note_references(args)}
        if name == "begin_batch":
            refs = self.note_references(args)
            if refs["requiresStyle"]:
                raise ApiError("请先询问用户需要哪种批注风格，再通过 styleInstructions 或 styleReferenceHandle 开始批次。", 409)
            start,end = args["start"],args["end"]
            outline = [] if "page" in start and "page" in end else list(outline_paths(self.backend.outline(doc)["items"]))
            return {"handle":args["handle"],"batchId":args["batchId"],"scope":resolve_scope(start,end,count,outline,search),
                    "noteReferences":refs}
        if name == "stage_batch":
            operations = []
            for op in args["operations"]:
                normalized = self.prepare_op(op, count, search)
                operations.append(normalized)
            return dict(args, operations=operations)
        if name == "search_text":
            start, end = args["startPage"], args.get("endPage", count)
            if not 1 <= start <= end <= count or len(args["query"]) > 2000:
                raise ApiError("Invalid search range or query")
            hits = []
            through = start-1
            overflow = []
            for page in range(start,min(end,start+15)+1):
                found = search(page-1,args["query"])
                room = 100-len(hits)
                hits.extend(dict(hit, page=page, occurrence=i+1) for i,hit in enumerate(found[:room]))
                if len(found)>room:
                    overflow.append(page)
                through = page
                if len(hits)>=100:
                    break
            return {"matches":hits,"truncatedPages":overflow,"nextPage":through+1 if through<end else None}
        page = args.get("page")
        if page is None or not 1 <= page <= count:
            raise ApiError("页码超出文档范围。")
        if name == "read_page":
            source = self.backend.text(doc,page-1)
            offset = args.get("offset",0)
            words = source["words"]
            return {"page":page,"width":source["width"],"height":source["height"],
                    "words":[{k:w[k] for k in ("text","rect","block","line","word")} for w in words[offset:offset+700]],
                    "nextOffset":offset+700 if offset+700 < len(words) else None}
        if name == "read_region_image":
            rect = args.get("rect", [0,0,1,1])
            if rect[2]<=0 or rect[3]<=0 or rect[0]+rect[2]>1.000001 or rect[1]+rect[3]>1.000001:
                raise ApiError("Invalid image crop")
            png = self.backend._call(self._render_region,doc,page-1,rect)
            return {"mimeType":"image/png","data":base64.b64encode(png).decode("ascii")}
        raise ApiError("Unknown AI tool")

    def _render_region(self, doc, index, rect):
        # Runs on the single native executor. Load only the requested page.
        bounds = self.backend._page(doc,index).rect
        x,y,w,h = (rect[0]*bounds.width, rect[1]*bounds.height, rect[2]*bounds.width, rect[3]*bounds.height)
        scale = min(3,1280/max(w,h))
        if scale < .05:
            raise ApiError("请求较小的区域以读取超大页面。")
        return self.backend._tile(doc,index,scale,x,y,w,h)

    @staticmethod
    def prepare_op(op, count, search):
        action = op["op"]
        if action != "create" and not op.get("id"):
            raise ApiError("请选择批注对象 ID 或本批的 @ref。")
        if action == "relink" and not op.get("targetId"):
            raise ApiError("重新链接需要目标批注框或链接控件的 targetId。")
        if op["op"] == "create" and (not op.get("type") or not op.get("page") or "id" in op):
            raise ApiError("新建操作需要 type、page，由阅读器分配 ID。")
        action_fields = {"delete":{"withCaption"}, "duplicate":{"withCaption"}, "relink":{"targetId"},
                         "unlink":set(), "erase":{"mode","points","diameter"}, "fit":{"axis"}}
        if action in action_fields:
            extra = set(op) - {"op","id","ref","type"} - action_fields[action]
        else:
            extra = set(op) & {"targetId","withCaption","mode","points","diameter","axis"}
        if extra:
            raise ApiError("此操作不支持以下字段：" + ", ".join(sorted(extra)))
        if max(op.get("page",1),op.get("target",{}).get("page",1),op.get("position",{}).get("page",1))>count:
            raise ApiError("页码超出文档范围。")
        if (op.get("type")=="highlight" and op["op"]=="create" and not op.get("quote")
                or op["op"]=="update" and "rects" in op and not op.get("quote") and op.get("type") not in ("region","image")):
            raise ApiError("文字标记必须从 quote 验证原文。")
        if not op.get("quote") or op.get("type") in ("region","image","ink","text"):
            return op
        if "page" not in op or op.get("type","highlight") != "highlight":
            raise ApiError("定位文字标记需要对应的 PDF 页码。")
        found = search(op["page"]-1,op["quote"])
        occurrence = op.get("occurrence")
        if occurrence is None and len(found)==1:
            occurrence = 1
        if occurrence is None or not 1<=occurrence<=len(found):
            choices = [{"occurrence":i+1, "text":m["text"], "rects":m["rects"]} for i,m in enumerate(found[:12])]
            raise ApiError("原文未唯一定位，请核对候选后用 occurrence 重试：" + json.dumps(choices,ensure_ascii=False))
        result = dict(op, rects=found[occurrence-1]["rects"])
        result.pop("occurrence",None)
        return result
