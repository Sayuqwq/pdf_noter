"""Optional, conservative glyph outline bounds for newly selected text marks.

All objects here are local to the caller's MuPDF thread and one page request.
"""
import math
import re


def mark_rects(fitz, page, words):
    """Return word-index to rotated-page mark rect; unsupported words are omitted."""
    try:
        mupdf = fitz.mupdf
        matrix = mupdf.FzMatrix()
        outline_glyph = mupdf.fz_outline_glyph
        bound_path = mupdf.ll_fz_bound_path
        traces = page.get_texttrace()
        # Avoid quadratic work on unusually fragmented or hostile pages.
        if len(words) * len(traces) > 2_000_000:
            return {}
        fonts = {}
        for xref, ext, kind, name, *_ in page.get_fonts(full=True):
            name = re.sub(r'^[A-Z]{6}\+', '', name)
            fonts.setdefault(name, set()).add((xref, ext, kind))
        font_cache, glyph_cache = {}, {}
        result, character_checks = {}, 0
        for index, word in enumerate(words):
            x0, y0, x1, y1, text = word[:5]
            candidates = []
            for trace in traces:
                if (trace.get('type') != 0 or trace.get('opacity', 0) <= 0 or trace.get('wmode') != 0
                        or tuple(trace.get('dir', ())) != (1.0, 0.0)):
                    continue
                box = trace.get('bbox', ())
                if len(box) != 4 or box[2] < x0 or box[0] > x1 or box[3] < y0 or box[1] > y1:
                    continue
                character_checks += len(trace['chars'])
                if character_checks > 2_000_000:
                    return result
                chars = [c for c in trace['chars'] if c[3][0] >= x0 - .05 and c[3][2] <= x1 + .05
                         and y0 - .05 <= c[2][1] <= y1 + .05]
                if ''.join(chr(c[0]) for c in chars) == text:
                    candidates.append((trace, chars))
            if len(candidates) != 1:
                continue
            trace, chars = candidates[0]
            entries = fonts.get(trace['font'], set())
            if len(entries) != 1:
                continue
            xref, ext, kind = next(iter(entries))
            if kind not in ('Type1', 'TrueType') or len(font_cache) >= 8 and xref not in font_cache:
                continue
            if xref not in font_cache:
                try:
                    _, _, _, data = page.parent.extract_font(xref)
                    if data:
                        font = fitz.Font(fontbuffer=data)
                    elif trace['font'] in ('Helvetica', 'Times-Roman', 'Courier'):
                        font = fitz.Font(fontname=trace['font'])
                    else:
                        continue
                    font_cache[xref] = font
                except Exception:
                    continue
            font = font_cache[xref]
            size = trace.get('size', 0)
            if not math.isfinite(size) or not 0 < size < 10000:
                continue
            low, high = math.inf, -math.inf
            for code, gid, origin, char_box in chars:
                if gid <= 0 or font.has_glyph(code) != gid:
                    break
                # Horizontal scaling or a substituted font makes the size-based
                # outline transform unreliable. Trace widths use glyph advances.
                advance = font.glyph_advance(code) * size
                if abs((char_box[2] - char_box[0]) - advance) > max(.1, abs(advance) * .05):
                    break
                key = (xref, gid)
                if key not in glyph_cache:
                    if len(glyph_cache) >= 2048:
                        break
                    try:
                        path = outline_glyph(font.this, gid, matrix)
                        if not path.m_internal:
                            break
                        glyph_cache[key] = fitz.Rect(bound_path(path.m_internal, None, matrix.internal()))
                    except Exception:
                        break
                glyph = glyph_cache[key]
                if glyph.is_empty or glyph.is_infinite or not all(math.isfinite(v) for v in glyph):
                    break
                low = min(low, origin[1] - glyph.y1 * size)
                high = max(high, origin[1] - glyph.y0 * size)
            else:
                if not (y0 - size <= low < high <= y1 + size):
                    continue
                rotated = fitz.Rect(x0, low, x1, high) * page.rotation_matrix
                original = fitz.Rect(x0, y0, x1, y1) * page.rotation_matrix
                axis = 0 if page.rotation in (0, 180) else 1
                bounds = page.rect
                if axis == 0:
                    result[index] = [original.x0 / bounds.width, (rotated.y0 - .6) / bounds.height,
                                     original.width / bounds.width, (rotated.height + 1.4) / bounds.height]
                else:
                    result[index] = [(rotated.x0 - .6) / bounds.width, original.y0 / bounds.height,
                                     (rotated.width + 1.4) / bounds.width, original.height / bounds.height]
        return result
    except Exception:
        return {}
