"""Accept inert, self-contained SVGs and retain their vector representation."""
import math
import re
from xml.etree import ElementTree as ET

SVG = "http://www.w3.org/2000/svg"
XLINK = "http://www.w3.org/1999/xlink"
ET.register_namespace("", SVG)
ET.register_namespace("xlink", XLINK)
ELEMENTS = set(("svg g defs symbol use path rect circle ellipse line polyline polygon text tspan "
                "textPath title desc style clipPath mask pattern linearGradient radialGradient stop "
                "marker filter feGaussianBlur feOffset feColorMatrix feBlend feComposite feFlood "
                "feMerge feMergeNode").split())
LOCAL = re.compile(r"#[\w.:-]+\Z")
LOCAL_URL = re.compile(r"""url\(\s*(['"]?)#[\w.:-]+\1\s*\)""", re.I)
INTERACTION_DECLARATION = re.compile(r"(^|(?<=[;{]))\s*(?:cursor|pointer-events|touch-action)\s*:[^;{}]*(?:;|(?=}|$))", re.I)
LINK_SELECTOR = re.compile(r"(?<![\w.#:\[=-])\ba(?=[\s.,:#\[>+~)]|$)")
LINK_MARK = "data-pdf-noter-static-link"


def remove_child(parent, child, previous):
    # Text after a removed script/metadata node still belongs to the drawing.
    if child.tail:
        if previous is None:
            parent.text = (parent.text or "") + child.tail
        else:
            previous.tail = (previous.tail or "") + child.tail
    parent.remove(child)


def safe_style(value):
    # Only local paint, clip and marker references may load a resource. CSS
    # escapes, at-rules and unrecognised resource functions would bypass this.
    clean = LOCAL_URL.sub("", value)
    if (re.search(r"""[\\@<>\x00-\x08]|/\*|(?:https?|file|data|blob):|//|(?:url|image|image-set|cross-fade|src|var|attr|element|paint|expression)\s*\(""", clean, re.I)
            or re.search(r"""(?:^|[;{])\s*(?:animation|transition|behavior|-moz-binding|cursor|content|background)(?:[-:\s])""", clean, re.I)):
        raise ValueError("SVG 样式包含动态或外部资源。")


def read_vector(path, *, restoring=False):
    if path.stat().st_size > 4 * 1024 * 1024:
        raise ValueError("SVG 超过 4 MiB。")
    text = path.read_bytes().decode("utf-8-sig").strip()
    text = re.sub(r"^<\?xml\s+[^?]*\?>", "", text, count=1).strip()
    if "<!" in re.sub(r"<!--.*?-->|<!\[CDATA\[.*?\]\]>", "", text, flags=re.S) or "<?" in text:
        raise ValueError("SVG 包含不支持的文档声明。")
    root = ET.fromstring(text)
    if root.tag not in ("svg", "{%s}svg" % SVG):
        raise ValueError("文件不是 SVG。")
    # Check the whole input, including subtrees that will be discarded.
    stack = [(root, 0)]
    count = 0
    while stack:
        el, depth = stack.pop()
        count += 1
        if depth > 96:
            raise ValueError("SVG 的嵌套深度超过 96 层。")
        if count > 30000:
            raise ValueError("SVG 的元素数量超过 30000。")
        stack.extend((child, depth + 1) for child in el)

    from svg_css import freeze_styles
    if not restoring:
        freeze_styles(root, safe_style)
    stack = [(root, False)]
    styles = []
    has_links = False
    while stack:
        el, in_text = stack.pop()
        tag = el.tag.rsplit("}", 1)[-1]
        link = tag == "a"
        if link:
            has_links = True
            tag = "tspan" if in_text else "g"
            el.set(LINK_MARK, "")
        if tag not in ELEMENTS:
            raise ValueError("SVG 含有不支持的元素 <%s>。" % tag[:80])
        el.tag = "{%s}%s" % (SVG, tag)
        for key, value in list(el.attrib.items()):
            local = key.split("}")[-1]
            if (local.lower().startswith("on") or not restoring and local in ("cursor", "pointer-events", "tabindex", "focusable",
                    "accesskey", "autofocus") or link and local in ("href", "target", "download", "rel",
                    "referrerpolicy", "ping", "hreflang", "type", "show", "actuate")):
                del el.attrib[key]
                continue
            if key.startswith("{") and key not in ("{%s}href" % XLINK, "{http://www.w3.org/XML/1998/namespace}space"):
                del el.attrib[key]
                continue
            if local in ("href", "src") and not LOCAL.fullmatch(value.strip()):
                raise ValueError("SVG 只能引用图内元素。")
            if local == "style" and not restoring:
                value = INTERACTION_DECLARATION.sub("", value)
                el.set(key, value)
            safe_style(value)
        if tag == "style":
            if not restoring:
                el.text = INTERACTION_DECLARATION.sub("", el.text or "")
            safe_style(el.text or "")
            styles.append(el)
        previous = None
        for child in list(el):
            if (child.tag.rsplit("}", 1)[-1] in ("metadata", "script") or
                    child.tag.startswith("{") and not child.tag.startswith("{%s}" % SVG)):
                remove_child(el, child, previous)
            else:
                stack.append((child, in_text or tag in ("text", "tspan", "textPath")))
                previous = child
    if has_links:
        # Keep author styles such as "a.node" on the static replacement.
        marker = "[" + LINK_MARK + "]"
        def static_selector(match):
            selector = LINK_SELECTOR.sub(marker, match.group(1))
            selector = re.sub(r":(?:any-link|link)\b", marker, selector)
            return selector + "{"
        for el in styles:
            el.text = re.sub(r"([^{}]+)\{", static_selector, el.text or "")
    # Assign a concrete intrinsic size to viewBox-only graphics for all consumers.
    view = root.get("viewBox")
    if view:
        values = [float(n) for n in re.split(r"[\s,]+", view.strip())]
        if len(values) != 4 or not all(math.isfinite(n) for n in values) or min(values[2:]) <= 0:
            raise ValueError("SVG 的 viewBox 无效。")
        for key, n in zip(("width","height"), values[2:]):
            if not root.get(key) or root.get(key).endswith("%"):
                root.set(key, format(n, ".12g"))
    content = ET.tostring(root, encoding="utf-8")
    if len(content) > 4 * 1024 * 1024:
        raise ValueError("SVG 超过 4 MiB。")
    return content
