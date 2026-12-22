"""Optional, conservative glyph outline bounds for newly selected text marks.

All objects here are local to the caller's MuPDF thread and one page request.
"""
import math
import re


def word_text_metrics(words, lines):
    """Interior caret stops, in reading order as fractions of each word.

    Use the extraction boxes, including invisible OCR advances. Glyph outlines
    are for the cross-axis mark height only. Both coordinates rotate with the
    page, so the ratios are unchanged by any quarter turn.
    """
    by_line = {}
    for i, word in enumerate(words):
        by_line.setdefault((word[5], word[6]), []).append(i)
    result = {}
    budget = 200_000
    for key, indices in by_line.items():
        line = lines.get(key)
        if not line:
            continue
        dx, dy = line.get("dir", (1, 0))
        if min(abs(dx), abs(dy)) > .01:
            continue
        axis = int(abs(dy) > abs(dx))
        forward = (dy if axis else dx) >= 0
        first, last = (axis, axis+2) if forward else (axis+2, axis)
        chars = [c for span in line.get("spans", ()) for c in span.get("chars", ())]
        budget -= len(chars)
        if budget < 0:
            break
        cursor = 0
        for i in sorted(indices, key=lambda j: words[j][7]):
            word = words[i]
            text = word[4]
            before = cursor
            while cursor < len(chars) and chars[cursor]["c"].isspace():
                cursor += 1
            spaces = cursor - before
            glyphs = chars[cursor:cursor+len(text)]
            if len(glyphs) != len(text) or any(g["c"] != c for g, c in zip(glyphs, text)):
                # Do not borrow another occurrence's positions on a mixed or
                # differently segmented line.
                break
            cursor += len(text)
            if before and spaces != 1:
                result[i] = {"spacesBefore": min(64, spaces)}
            if not 1 < len(text) <= 8192:
                continue
            length = word[last] - word[first]
            if not math.isfinite(length) or abs(length) < 1e-6:
                continue
            edges = []
            for left, right in zip(glyphs, glyphs[1:]):
                boundary = (left["bbox"][last] + right["bbox"][first]) / 2
                edge = round((boundary-word[first])/length, 7)
                if not (edges[-1] if edges else 0) < edge < 1:
                    break
                edges.append(edge)
            else:
                result.setdefault(i, {})["charEdges"] = edges
    return result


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
