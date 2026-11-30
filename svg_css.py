"""Freeze local SVG style variables and screen media at their intrinsic viewport."""
import re

import cssselect2
import tinycss2


VARIABLE = re.compile(r"var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*?))?\)", re.I)
SELECTOR = re.compile(r"^(?:[\w.#*,\s>+-]|:root\b|:link\b|:any-link\b)+$")


def freeze_styles(root, safe):
    styles = [node for node in root.iter() if node.tag.rsplit("}", 1)[-1] == "style"]
    extended = re.compile(r"var\s*\(|@media\b|(?:^|[;{])\s*--", re.I)
    if not any(extended.search(node.text or "") for node in styles) and not any(
            extended.search(value) for node in root.iter() for value in node.attrib.values()):
        return
    matcher = cssselect2.Matcher()
    width = re.match(r"^\s*(\d+(?:\.\d+)?)(?:px)?$", root.get("width", ""))
    box = re.split(r"[\s,]+", root.get("viewBox", "").strip())
    width = float(width[1]) if width else float(box[2]) if len(box) == 4 else 300
    rule_count = 0

    def declarations(tokens):
        result = []
        for decl in tinycss2.parse_declaration_list(tokens, skip_comments=True, skip_whitespace=True):
            if decl.type != "declaration":
                raise ValueError("SVG 样式声明无效。")
            name = decl.name if decl.name.startswith("--") else decl.lower_name
            if name in ("cursor", "pointer-events", "touch-action"):
                continue
            value = tinycss2.serialize(decl.value).strip()
            # Validate references even on unmatched selectors or inside fallbacks.
            safe(name + ":" + re.sub(r"\bvar\s*\(", "(", value, flags=re.I))
            result.append((name, value, decl.important))
        return result

    def media_matches(query):
        for alternative in query.lower().split(","):
            active = True
            for term in re.split(r"\s+and\s+", alternative.strip()):
                if term in ("all", "screen"):
                    continue
                limit = re.fullmatch(r"\(\s*(min|max)-width\s*:\s*(\d+(?:\.\d+)?)px\s*\)", term)
                if limit:
                    active &= width >= float(limit[2]) if limit[1] == "min" else width <= float(limit[2])
                else:
                    active = False
            if active:
                return True
        return False

    def rules(tokens, enabled=True, depth=0):
        nonlocal rule_count
        for rule in tinycss2.parse_rule_list(tokens, skip_comments=True, skip_whitespace=True):
            rule_count += 1
            if depth > 8 or rule_count > 512:
                raise ValueError("SVG 样式表过于复杂。")
            selector = tinycss2.serialize(getattr(rule, "prelude", [])).strip()
            if rule.type == "at-rule" and rule.lower_at_keyword == "media" and rule.content is not None:
                rules(rule.content, enabled and media_matches(selector), depth + 1)
                continue
            if rule.type != "qualified-rule" or len(selector) > 512 or not SELECTOR.fullmatch(selector):
                raise ValueError("SVG 包含不支持的样式规则。")
            values = declarations(rule.content)
            if enabled:
                for compiled in cssselect2.compile_selector_list(selector):
                    matcher.add_selector(compiled, values)

    for node in styles:
        rules(node.text or "")
        node.text = ""

    remaining = 4 * 1024 * 1024
    def resolve(value, variables, seen=()):
        nonlocal remaining
        remaining -= len(value) + 1
        if remaining < 0:
            raise ValueError("SVG 样式展开超过大小限制。")
        def substitute(match):
            key, fallback = match.groups()
            if key in seen or len(seen) >= 12 or key not in variables and fallback is None:
                raise ValueError("SVG 样式变量未定义或循环引用。")
            return resolve(variables.get(key, fallback), variables, seen + (key,))
        if len(value) > 8192:
            raise ValueError("SVG 样式变量过长。")
        pieces, end, size = [], 0, 0
        for match in VARIABLE.finditer(value):
            piece = value[end:match.start()] + substitute(match)
            size += len(piece)
            if size > 8192:
                raise ValueError("SVG 样式变量过长。")
            pieces.append(piece)
            end = match.end()
        return "".join(pieces) + value[end:]

    def visit(wrapped, inherited):
        element = wrapped.etree_element
        values = {}
        def cascade(items, priority):
            for key, value, important in items:
                rank = (important, priority)
                if key not in values or rank >= values[key][0]:
                    values[key] = (rank, value)
        for specificity, order, _, items in matcher.match(wrapped):
            cascade(items, (0, specificity, order))
        if "style" in element.attrib:
            cascade(declarations(element.attrib.pop("style")), (1, (), 0))
        variables = dict(inherited)
        variables.update((key, value) for key, (_, value) in values.items() if key.startswith("--"))
        for key, value in list(element.attrib.items()):
            if VARIABLE.search(value):
                value = resolve(value, variables)
                safe(value)
                element.set(key, value)
        style = ";".join(key + ":" + resolve(value, variables) for key, (_, value) in values.items()
                         if not key.startswith("--"))
        if style:
            safe(style)
            element.set("style", style)
        for child in wrapped.iter_children():
            visit(child, variables)
    visit(cssselect2.ElementWrapper.from_xml_root(root), {})
