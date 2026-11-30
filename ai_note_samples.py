"""Small plain-text samples of the reader's own annotations."""
from html.parser import HTMLParser
import re
import unicodedata


BODY_LIMIT = 480
QUOTE_LIMIT = 160
RICH_LIMIT = 4096


class _NoteText(HTMLParser):
    hidden_tags = {"script", "style", "head", "template", "noscript", "iframe", "object",
                   "svg", "canvas", "audio", "video", "textarea", "title"}
    block_tags = {"p", "div", "blockquote", "li", "pre", "tr", "td", "th", "hr",
                  "h1", "h2", "h3", "h4", "h5", "h6"}

    def __init__(self):
        super().__init__()
        self.parts = []
        self.hidden = []

    def handle_starttag(self, tag, attrs):
        if tag in self.hidden_tags:
            self.hidden.append(tag)
        elif not self.hidden and tag == "br":
            self.parts.append("\n")
        elif not self.hidden and tag in self.block_tags:
            self.line_break()

    def handle_endtag(self, tag):
        if self.hidden:
            if tag == self.hidden[-1]:
                self.hidden.pop()
        elif tag in self.block_tags:
            self.line_break()

    def handle_data(self, data):
        if not self.hidden:
            self.parts.append(data)

    def line_break(self):
        if self.parts and not self.parts[-1].endswith("\n"):
            self.parts.append("\n")


def _rich_text(value):
    if not isinstance(value, str) or not value:
        return ""
    # JavaScript bounds the live markup in UTF-16 units before sending it.
    prefix = value[:RICH_LIMIT].encode("utf-16-le", errors="surrogatepass")
    markup = prefix[:RICH_LIMIT * 2].decode("utf-16-le", errors="ignore")
    parser = _NoteText()
    try:
        # Leave an incomplete final tag buffered so its attributes cannot become text.
        parser.feed(markup)
    except (AssertionError, ValueError):
        return ""
    return re.sub(r"\bdata:[^\s<>\"']+", "", "".join(parser.parts), flags=re.I)


def _excerpt(value, limit):
    return value.strip()[:limit].rstrip() if isinstance(value, str) else ""


def _text_key(text):
    normalized = unicodedata.normalize("NFKC", text).casefold()
    return " ".join(normalized.split()).strip(" \"'“”‘’")


def select_examples(notes, limit, lecture=False, include_ai=False):
    """A user-selected example may contain either human or AI annotations."""
    if type(limit) is not int or limit <= 0:
        return []
    examples, seen = [], set()
    candidates = {}
    for note in notes:
        if not isinstance(note, dict) or (not (lecture or include_ai) and note.get("ai")) or note.get("inkOnly"):
            continue
        kind = note.get("type", "highlight")
        page = note.get("pageIndex")
        if (kind not in ("highlight", "region", "ink", "image", "text", "link")
                or type(page) is not int or page < 0):
            continue
        body = _excerpt(note.get("description" if kind == "link" else "comment"), BODY_LIMIT)
        if not body and kind != "link":
            for field in ("commentHtml", "commentSource"):
                body = _excerpt(_rich_text(note.get(field)), BODY_LIMIT)
                if body:
                    break
        key = _text_key(body)
        if key in seen or not any(char.isalnum() for char in key):
            continue
        # Compare excerpts over the same window, even when the emitted quote is shorter.
        quote = _excerpt(note.get("quote"), BODY_LIMIT)
        if key in _text_key(quote):
            continue
        sample = {"page": page + 1, "type": kind, "quote": quote[:QUOTE_LIMIT].rstrip(), "body": body}
        for field in ("style", "color"):
            value = note.get(field)
            if isinstance(value, str) and 0 < len(value) <= 32:
                sample[field] = value
        seen.add(key)
        if lecture:
            heading = body.splitlines()[0][:72]
            role = next((role for role, pattern in (
                ("导入", r"开场|导入|引入|本页要|学习目标"),
                ("图解", r"图\s*\d|图解|看图|示意图"),
                ("步骤", r"步骤|第[一二三]步|流程|顺序"),
                ("小结", r"总结|小结|收束|回顾|要点"),
            ) if re.search(pattern, heading)), "讲解")
            sample["role"] = role
            candidates.setdefault((sample["page"], role), sample)
            continue
        examples.append(sample)
        if len(examples) == limit:
            break
    if lecture:
        pool = list(candidates.values())
        pages, roles = set(), set()
        while pool and len(examples) < limit:
            def rank(item):
                page, role = item["page"], item["role"]
                distance = min((abs(page - used) for used in pages), default=0)
                return (page not in pages, role not in roles, role != "讲解", distance, -page)
            sample = max(pool, key=rank)
            pool.remove(sample)
            pages.add(sample["page"])
            roles.add(sample["role"])
            examples.append(sample)
        examples.sort(key=lambda item: item["page"])
    return examples
