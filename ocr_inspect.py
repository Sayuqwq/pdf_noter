"""Classify logical lines and their protected regions on the reader's native PDF executor."""
from collections import Counter
import math
import fitz

from translation_pdf import _key


def inspect_page(page):
    bounds = page.rect
    rotate = page.rotation_matrix
    paints = page.get_bboxlog()
    images = [(i, fitz.Rect(box)) for i,(kind,box,*_) in enumerate(paints) if kind == "fill-image"]
    kinds = {}
    traces = page.get_texttrace()
    complex_order = len(images) * len(traces) > 300000
    for run in traces:
        rect = fitz.Rect(run["bbox"])
        hidden = run["type"] == 3
        covered = [] if complex_order else [i for i,box in images if box.contains(rect.tl + (rect.br-rect.tl)*0.5)]
        if complex_order or run.get("opacity", 1) <= .01 or (not hidden and any(i>run["seqno"] for i in covered)):
            kind = "uncertain"
        elif hidden:
            kind = "ocr" if covered else "uncertain"
        else:
            kind = "native"
        for char, _, origin, _ in run["chars"]:
            if 0 <= char <= 0x10ffff:
                key = _key(chr(char),origin)
                kinds[key] = kind if kinds.get(key,kind)==kind else "uncertain"
    def normalized(box):
        rect = (fitz.Rect(box) * rotate) & bounds
        if rect.is_empty or not all(map(math.isfinite,rect)):
            return None
        return [rect.x0/bounds.width,rect.y0/bounds.height,rect.x1/bounds.width,rect.y1/bounds.height]
    lines = []
    retained = []
    flags = fitz.TEXTFLAGS_RAWDICT & ~fitz.TEXT_PRESERVE_IMAGES
    for block in page.get_text("rawdict",flags=flags)["blocks"]:
        for line in block.get("lines", []):
            chars = [c for span in line["spans"] for c in span["chars"] if c["c"].strip()]
            box = normalized(line["bbox"])
            if not chars or not box:
                continue
            votes = {kinds.get(_key(c["c"],c["origin"]),"uncertain") for c in chars}
            kind = votes.pop() if len(votes)==1 else "uncertain"
            lines.append([kind,box])
            if kind != "ocr":
                retained.append("".join(c["c"] for c in chars))
    counts = Counter(kind for kind,_ in lines)
    selectable = {(word[5],word[6]) for word in page.get_text("words")
                  if word[4].strip() and normalized(word[:4]) is not None}
    return {"lines":lines, "retained":retained, "counts":dict(counts), "selectableLines":len(selectable),
            "width":bounds.width, "height":bounds.height,
            "rotation":page.rotation, "candidate":bool(images) or (not lines and bool(paints)),
            "images":[b for _,r in images for b in [normalized(r)] if b]}
