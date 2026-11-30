"""Read internal bookmark and page-link positions on the owning MuPDF executor thread.

PyMuPDF 1.24's detailed TOC uses different coordinate systems for direct and
named destinations. The native outline URI resolver handles both, including
crop boxes and rotation. Raw destination operands are inspected only to retain
missing-coordinate information that the high-level dictionaries discard.
"""
import math
from urllib.parse import urljoin

from external_links import browser_url


def _finite(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _destination_array(pdf, obj, native):
    destination = native.pdf_dict_gets(obj, "Dest")
    if native.pdf_is_null(destination):
        action = native.pdf_dict_gets(obj, "A")
        if native.pdf_to_name(native.pdf_dict_gets(action, "S")) != "GoTo":
            return None
        destination = native.pdf_dict_gets(action, "D")
    # Named destinations may use either the old Dests dictionary or a name
    # tree, and may themselves be indirect objects or {D: [...]} dictionaries.
    for _ in range(16):
        destination = native.pdf_resolve_indirect(destination)
        if native.pdf_is_array(destination):
            return destination
        if native.pdf_is_name(destination) or native.pdf_is_string(destination):
            destination = native.pdf_lookup_dest(pdf, destination)
        elif native.pdf_is_dict(destination):
            destination = native.pdf_dict_gets(destination, "D")
        else:
            return None
    return None


def _destination_axes(document, xref, fitz):
    """Return which PDF-coordinate axes were explicitly supplied, or None."""
    if type(xref) is not int or xref <= 0:
        return None
    native = fitz.mupdf
    pdf = native.pdf_document_from_fz_document(document.this)
    destination = _destination_array(pdf, native.pdf_load_object(pdf, xref), native)
    if destination is None:
        return None

    kind = native.pdf_to_name(native.pdf_array_get(destination, 1))

    def number(index):
        value = native.pdf_array_get(destination, index)
        return bool(native.pdf_is_number(value)) and _finite(native.pdf_to_real(value))

    if kind == "XYZ":
        return number(2), number(3)
    if kind in ("FitH", "FitBH"):
        return False, number(2)
    if kind in ("FitV", "FitBV"):
        return number(2), False
    if kind == "FitR":
        return (True, True) if all(number(i) for i in range(2, 6)) else None
    if kind in ("Fit", "FitB"):
        return False, False
    return None


def outline_items(document, page_count, fitz):
    """Return plain JSON values; no native objects leave the caller's thread."""
    entries = document.get_toc(simple=False)
    items = []
    node = document.outline
    parents = []
    for index, entry in enumerate(entries):
        level, title, page = entry[:3]
        details = entry[3] if len(entry) > 3 and isinstance(entry[3], dict) else {}
        page_index = page - 1 if type(page) is int and 1 <= page <= page_count else None
        item = {"id": str(index), "level": level, "title": title,
                "pageIndex": page_index, "target": None, "precision": None}
        if page_index is not None:
            item.update(target={"x": None, "y": None}, precision="page")
            try:
                if node is None or node.is_external or not node.uri or not node.uri.startswith("#"):
                    item.update(pageIndex=None, target=None, precision=None)
                else:
                    target_page, x, y = document.resolve_link(node.uri)
                    if type(target_page) is not int or target_page != page_index:
                        # A malformed destination must not silently select a
                        # different PDF page from the validated outline target.
                        raise ValueError("Inconsistent outline destination")
                    axes = _destination_axes(document, details.get("xref"), fitz)
                    page_object = document[page_index]
                    bounds = page_object.rect
                    if axes is not None and all(axes):
                        valid_x, valid_y = True, True
                    elif axes is not None and page_object.rotation % 180 == 0:
                        valid_x, valid_y = axes
                    else:
                        # On quarter-turned pages the bundled resolver can
                        # substitute zero for a missing operand before rotating.
                        # It is not a reliable section point: retain page-only
                        # navigation rather than reporting an invented height.
                        valid_x, valid_y = False, False
                    item["target"] = {
                        "x": min(1.0, max(0.0, x / bounds.width)) if valid_x and _finite(x) and bounds.width > 0 else None,
                        "y": min(1.0, max(0.0, y / bounds.height)) if valid_y and _finite(y) and bounds.height > 0 else None,
                    }
                    if item["target"]["y"] is not None:
                        item["precision"] = "position"
            except Exception:
                # Bad names, malformed operands and unsupported targets affect
                # this entry only. Keep its valid page and the rest of the tree.
                pass
        items.append(item)
        if node is not None:
            if node.down is not None:
                if node.next is not None:
                    parents.append(node.next)
                node = node.down
            elif node.next is not None:
                node = node.next
            else:
                node = parents.pop() if parents else None
    return items


def _link_point(dest, kind, bounds, matrix, fitz):
    native = fitz.mupdf

    def operand(i):
        obj = native.pdf_array_get(dest, i)
        value = native.pdf_to_real(obj) if native.pdf_is_number(obj) else None
        return value if _finite(value) else None

    x = y = None
    if kind == "FitR":
        coords = [operand(i) for i in range(2, 6)]
        if None in coords:
            return None
        box = fitz.Rect(coords) * matrix
        x, y = box.x0, box.y0
    elif kind in ("XYZ", "FitH", "FitBH", "FitV", "FitBV"):
        u = operand(2) if kind in ("XYZ", "FitV", "FitBV") else None
        v = operand(2) if kind in ("FitH", "FitBH") else None
        if kind == "XYZ":
            v = operand(3)
        # A missing operand only invalidates the displayed axis that depends
        # on it. A quarter turn swaps that dependency.
        point = fitz.Point(u or 0, v or 0) * matrix
        if (u is not None or not matrix.a) and (v is not None or not matrix.c):
            x = point.x
        if (u is not None or not matrix.b) and (v is not None or not matrix.d):
            y = point.y
    elif kind not in ("Fit", "FitB"):
        return None
    return {"x": min(1, max(0, (x - bounds.x0) / bounds.width)) if x is not None else None,
            "y": min(1, max(0, (y - bounds.y0) / bounds.height)) if y is not None else None}


def page_links(page, fitz):
    """Hotspots and destinations use the same displayed (cropped, rotated) page space."""
    native = fitz.mupdf
    document = page.parent
    pdf = native.pdf_document_from_fz_document(document.this)
    frames = {}

    def frame(index):
        if index not in frames:
            box, matrix = native.FzRect(), native.FzMatrix()
            obj = native.pdf_lookup_page_obj(pdf, index)
            native.pdf_page_obj_transform(obj, box, matrix)
            bounds = native.fz_transform_rect(box, matrix)
            frames[index] = (fitz.Rect(bounds.x0, bounds.y0, bounds.x1, bounds.y1),
                             fitz.Matrix(matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f))
        return frames[index]

    links = []
    base = native.pdf_dict_gets(native.pdf_dict_gets(native.pdf_dict_gets(native.pdf_trailer(pdf), "Root"), "URI"), "Base")
    base_url = native.pdf_to_text_string(base) if native.pdf_is_string(base) else ""
    for xref, subtype, _ in page.annot_xrefs():
        if subtype != native.PDF_ANNOT_LINK:
            continue
        try:
            annotation = native.pdf_load_object(pdf, xref)
            flags = native.pdf_to_int(native.pdf_dict_gets(annotation, "F"))
            if flags & (fitz.PDF_ANNOT_IS_HIDDEN | fitz.PDF_ANNOT_IS_NO_VIEW):
                continue
            action = native.pdf_dict_gets(annotation, "A")
            if (native.pdf_is_null(native.pdf_dict_gets(annotation, "Dest")) and
                    native.pdf_to_name(native.pdf_dict_gets(action, "S")) == "URI"):
                uri = native.pdf_dict_gets(action, "URI")
                if not native.pdf_is_string(uri):
                    continue
                raw_url = native.pdf_to_text_string(uri)
                url = browser_url(urljoin(base_url, raw_url) if base_url and raw_url else raw_url)
                if url is None:
                    continue
                link = {"url": url}
            else:
                dest = _destination_array(pdf, annotation, native)
                if dest is None:
                    continue
                target_page = native.pdf_array_get(dest, 0)
                if native.pdf_to_name(native.pdf_dict_gets(target_page, "Type")) != "Page":
                    continue
                index = native.pdf_lookup_page_number(pdf, target_page)
                if not 0 <= index < len(document):
                    continue
                kind = native.pdf_to_name(native.pdf_array_get(dest, 1))
                target = _link_point(dest, kind, *frame(index), fitz)
                if target is None:
                    continue
                link = {"pageIndex": index, "target": target,
                        "precision": "position" if target["y"] is not None else "page"}
            source, transform = frame(page.number)
            raw = native.pdf_to_rect(native.pdf_dict_gets(annotation, "Rect"))
            rect = (fitz.Rect(raw.x0, raw.y0, raw.x1, raw.y1) * transform) & source
            if rect.is_empty:
                continue
            link["rect"] = [(rect.x0-source.x0)/source.width, (rect.y0-source.y0)/source.height,
                            rect.width/source.width, rect.height/source.height]
            links.append(link)
        except (RuntimeError, ValueError, OverflowError, ZeroDivisionError):
            # An unreadable annotation must not disable its siblings.
            continue
    return links
