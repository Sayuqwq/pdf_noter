"""Reflow proven fragments of a previously published page in a disposable copy."""

import re
from collections import Counter, defaultdict

import fitz

import translation_pdf as pdf


def _forms(page):
    objects = page.get_xobjects()
    streams = page.get_contents()
    invocation = (re.fullmatch(rb'\s*q\s+/(fzFrm\d+)\s+Do\s+Q\s*', page.parent.xref_stream(streams[-1]))
                  if streams else None)
    if not invocation:
        return []
    name = invocation[1].decode('ascii')
    wrappers = {x for x, alias, parent, _ in objects if not parent and alias == name
                and page.parent.xref_stream(x).strip() == b'/fullpage Do'}
    layers = {x for x, name, parent, _ in objects if parent in wrappers and name == 'fullpage'}
    return [(x, fitz.Rect(box) * page.transformation_matrix) for x, name, parent, box in objects
            if parent in layers and re.fullmatch(r'fzFrm\d+', name)
            and page.parent.xref_stream(x).strip() == b'/fullpage Do']


def _form_text(doc, page, xref):
    doc.xref_set_key(page.xref, 'Resources', '<</XObject <</Fragment %d 0 R>>>>' % xref)
    page = doc.reload_page(page)
    lines, keys = [], []
    for block in page.get_text('rawdict', flags=pdf.RAW_FLAGS)['blocks']:
        for line in block.get('lines', []):
            chars = [c for span in line['spans'] for c in span['chars']]
            lines.append(''.join(c['c'] for c in chars).strip())
            keys.extend(pdf._key(c['c'], c['origin']) for c in chars if not c['c'].isspace())
    return page, lines, keys


def _join(parts, target):
    value = ''.join(parts).strip()
    if pdf._source_script(target) in ('han', 'japanese'):
        # A fragment ending in 第 was separately positioned before a source numeral.
        value = re.sub(r'第\s+(?=\d)', '第', value)
        value = re.sub(r'(?<=\d)\s+(?=[阶段章節节版页頁])', '', value)
        value = re.sub(r'\s+([，。：；！？、])', r'\1', value)
    return value


def repair_page(original, published, source, target):
    """Return a one-page PDF or None. Both input pages remain read-only."""
    if (original.rect != published.rect or original.cropbox != published.cropbox
            or original.rotation != published.rotation or pdf._optional_page(published)):
        return None
    with pdf._content_page(original) as native, pdf._copy_page(published) as view, pdf._copy_page(published) as probe:
        raw = view[0]
        old, _, _ = pdf._analyse(native, source, original.number, 1)
        new, _, _ = pdf._analyse(native, source, original.number, 2)
        candidates = [unit for unit in new if unit.protected_tokens and unit.direction_ok
                      and all(g.kind == 'native' for g in unit.glyphs())]
        if not candidates:
            return None
        _, displayed, _ = pdf._analyse(raw, source, published.number, 1)
        by_key = defaultdict(list)
        for g in displayed:
            by_key[pdf._key(g.c, g.origin)].append(g)
        def key(g):
            return pdf._key(g.c, g.origin)
        firsts = defaultdict(list)
        for unit in old:
            firsts[key(unit.first)].append(unit)
        grid = pdf._Grid(displayed)
        test = probe[0]
        forms = _forms(test)
        if not forms or len(forms) > 500:
            return None
        stream = probe.get_new_xref()
        probe.update_object(stream, '<<>>')
        probe.update_stream(stream, b'q /Fragment Do Q')
        test.set_contents(stream)
        replacements, native_parts, replaced_forms = [], [], set()
        images = [fitz.Rect(r) for kind, r in raw.get_bboxlog() if kind == "fill-image"]
        used = set()
        for unit in candidates:
            chars = [g for line in unit.lines for g in line]
            positions = {key(g): i for i, g in enumerate(chars) if not g.c.isspace()}
            if len(positions) != len(unit.glyphs()):
                continue
            cuts = {}
            for start, at in positions.items():
                for part in firsts.get(start, ()):
                    indices = [positions.get(key(g), -1) for g in part.glyphs()]
                    if -1 in indices or indices != sorted(indices):
                        continue
                    end = indices[-1] + 1
                    if len([g for g in chars[at:end] if not g.c.isspace()]) != len(indices):
                        continue
                    box = pdf._union(part.rects)
                    matches = [x for x, rect in forms if max(abs(a-b) for a,b in zip(rect,box)) < .09]
                    if len(matches) == 1:
                        cuts[at] = (end, matches[0])
            if not cuts:
                continue
            at, pieces, visible, retained = 0, [], [], []
            while at < len(chars):
                if at in cuts:
                    end, x = cuts[at]
                    test, lines, keys = _form_text(probe, test, x)
                    if not keys or any(len(by_key[k]) != 1 for k in keys):
                        break
                    sep = '' if pdf._source_script(target) in ('han', 'japanese') else ' '
                    pieces.append(sep.join(lines))
                    visible.extend(by_key[k][0] for k in keys)
                    at = end
                else:
                    g = chars[at]
                    if not g.c.isspace():
                        found = by_key.get(key(g), ())
                        if len(found) != 1:
                            break
                        visible.append(found[0])
                        retained.append(found[0])
                    pieces.append(g.c)
                    at += 1
                if at < len(chars) and any(chars[at] is line[0] for line in unit.lines[1:]):
                    pieces.append(' ')
            if at != len(chars) or not visible or used.intersection(visible) or len(set(visible)) != len(visible):
                continue
            # Seed only the actual displayed glyphs. Use the original paragraph's
            # full box and style to render its replacement, including all literals.
            box = pdf._union(unit.rects) & raw.rect
            if any(rect.intersects(box) for rect in images) or any(not (box + (-1,-1,1,1)).contains(g.rect) for g in visible):
                continue
            mask = pdf._Unit([[g] for g in visible], '', '', 0, False, True, id=unit.id,
                             rects=[g.rect for g in visible])
            seeds = pdf._redact_seeds(mask, grid)
            if not seeds:
                continue
            rendered = pdf._render_target(unit, _join(pieces,target), target, box)
            if not rendered or pdf._would_cover_text(rendered, box, grid.near(box) - set(visible)):
                continue
            replacements.append(pdf._Replacement(mask, box, rendered, seeds, []))
            used.update(visible)
            replaced_forms.update(x for end,x in cuts.values())
            native_parts.extend(retained)
        if not replacements:
            return None
        # Native redaction rewrites nested Form XObjects (and can shift their
        # glyphs). Isolate the application's final overlay while editing the base.
        streams = raw.get_contents()
        if not streams or not re.fullmatch(rb'\s*q\s+/(fzFrm\d+)\s+Do\s+Q\s*', view.xref_stream(streams[-1])):
            return None
        with pdf._copy_page(published) as overlay, fitz.open() as out:
            layer = overlay[0]
            if _forms(layer) != forms:
                return None
            layer.set_contents(layer.get_contents()[-1])
            for xref in replaced_forms:
                overlay.update_stream(xref, b'q Q')
            out.insert_pdf(published.parent, from_page=published.number, to_page=published.number)
            page = out[0]
            rotation = page.rotation
            page.set_rotation(0)
            annots = out.xref_get_key(page.xref, 'Annots')
            if annots[0] != 'null':
                out.xref_set_key(page.xref, 'Annots', '[]')
            out.update_stream(page.get_contents()[-1], b' ')
            page = out.reload_page(page)
            if native_parts:
                base = pdf._counter(page)
                native_keys = Counter(key(g) for g in native_parts)
                if native_keys - base:
                    return None
                native_mask = pdf._Unit([[g] for g in native_parts], '', '', 0, False, True,
                                        rects=[g.rect for g in native_parts])
                seeds = pdf._redact_seeds(native_mask, grid)
                if not seeds:
                    return None
                pdf._erase(page, [pdf._Replacement(native_mask, None, None, seeds, [])])
                if pdf._counter(page) != base - native_keys:
                    return None
            page.show_pdf_page(page.rect, overlay)
            if pdf._counter(page) != pdf._expected(Counter(key(g) for g in displayed), replacements):
                return None
            for item in replacements:
                with fitz.open('pdf', item.pdf) as fragment:
                    page.show_pdf_page(item.box, fragment)
            if annots[0] != 'null':
                out.xref_set_key(page.xref, 'Annots', annots[1])
            page.set_rotation(rotation)
            return out.tobytes(garbage=3, deflate=True)
