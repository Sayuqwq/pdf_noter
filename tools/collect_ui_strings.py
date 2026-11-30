"""Update the Simplified Chinese UI inventory. Run from a checkout with npm ci."""
import ast
from collections import defaultdict
from difflib import SequenceMatcher
import hashlib
from html.parser import HTMLParser
import json
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parents[1]
HAN = re.compile(r"[\u3400-\u9fff]")
CATALOG = ROOT / "web/locales/zh-CN.json"
ATTRS = {"title", "aria-label", "aria-description", "placeholder", "alt"}


class UiHtml(HTMLParser):
    def __init__(self, emit):
        super().__init__(convert_charrefs=True)
        self.emit = emit
        self.skip = None

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style"):
            self.skip = tag
        for name, value in attrs:
            if value and name in ATTRS:
                self.emit(value)

    def handle_endtag(self, tag):
        if self.skip == tag:
            self.skip = None

    def handle_data(self, data):
        if not self.skip:
            self.emit(data)


def source_rows():
    web = ROOT / "web"
    paths = sorted(web.glob("*.js")) + sorted((web / "note-editor").glob("*.js"))
    files = [p.relative_to(ROOT).as_posix() for p in paths if HAN.search(p.read_text(encoding="utf-8"))]
    stdout = subprocess.check_output(["node", "tools/ui-js-strings.cjs", *files], cwd=ROOT)
    yield from json.loads(stdout)
    for p in sorted(web.glob("*.html")):
        items = []
        UiHtml(items.append).feed(p.read_text(encoding="utf-8"))
        for s in items:
            yield s, p.relative_to(ROOT).as_posix(), "html"
    for p in sorted(ROOT.glob("*.py")):
        if p.name.startswith("ai_") or p.name in ("pdf_noter_mcp.py", "native_ui_language.py"):
            continue
        tree = ast.parse(p.read_text(encoding="utf-8-sig"))
        def visit(node, scope):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                scope = node.name
            if (p.name, scope) in {("pdf_backend.py", "_demo"), ("translation_reflow.py", "_join")}:
                return  # Generated book contents and text-processing expressions.
            if isinstance(node, ast.JoinedStr):
                txt = ""
                i = 0
                for part in node.values:
                    if isinstance(part, ast.FormattedValue):
                        txt += "{%d}" % i
                        i += 1
                    else:
                        txt += part.value
                yield txt, p.name, scope
            elif isinstance(node, ast.Constant) and isinstance(node.value, str):
                yield node.value, p.name, scope
            else:
                for child in ast.iter_child_nodes(node):
                    yield from visit(child, scope)
        yield from visit(tree, "ui")


def main():
    old = json.loads(CATALOG.read_text(encoding="utf-8"))["entries"] if CATALOG.exists() else {}
    by_text = {v["source"]: k for k, v in old.items() if not k.startswith("release.")}
    used, found = set(old), {}

    def add(text, file, context, fixed=None):
        text = text.strip()
        if not HAN.search(text) or "\x00" in text:
            return
        if not fixed and re.search(r"</?[a-zA-Z][\w-]*(?:\s|/?>)", text):
            UiHtml(lambda part: add(part, file, context)).feed(text)
            return
        if file.endswith(".py") and "%" in text:
            indices = iter(range(1000))
            text = re.sub(r"%[ds]", lambda _: "{%d}" % next(indices), text)
        key = fixed or by_text.get(text)
        if not key:
            prefix = Path(file).stem + "." + context + "."
            i = 1
            while prefix + str(i) in used:
                i += 1
            key = prefix + str(i)
            by_text[text] = key
        if key not in found:
            found[key] = {"source":text, "hash":hashlib.sha256(text.encode("utf-8")).hexdigest(),
                          "context":file + " / " + context}
            used.add(key)

    for row in source_rows():
        add(*row)
    # Existing source matches retain their keys across moves. A rewritten label
    # between surviving neighbors in the same function also keeps its identity.
    # Its changed fingerprint still requires review in every target language.
    def scopes(entries):
        grouped = defaultdict(list)
        for key, item in entries.items():
            if not key.startswith("release."):
                grouped[item["context"]].append(key)
        return grouped
    previous = scopes(old)
    renamed = {}
    for context, current_keys in scopes(found).items():
        old_keys = previous[context]
        matcher = SequenceMatcher(None, old_keys, current_keys, autojunk=False)
        for tag, a, b, c, d in matcher.get_opcodes():
            if tag == "replace" and b - a == d - c:
                for older, newer in zip(old_keys[a:b], current_keys[c:d]):
                    if older not in found and newer not in old:
                        renamed[newer] = older
    found = {renamed.get(key, key): value for key, value in found.items()}
    CATALOG.parent.mkdir(exist_ok=True)
    CATALOG.write_text(json.dumps({"locale":"zh-CN","entries":found},ensure_ascii=False,indent=2)+"\n",encoding="utf-8")
    print(f"{len(found)} Chinese UI entries")


if __name__ == "__main__":
    main()
