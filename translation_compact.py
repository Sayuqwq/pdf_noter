"""Losslessly inline the simple Form hierarchy emitted by older translation workers.

Only the final, recognisable PDF Noter overlay on a reported translated page
is eligible. Unknown PDF instructions/resources stay in the original form.
"""
from collections import defaultdict
import hashlib
import re

import fitz

from translation_layer import layer_signature


NUMBER = rb'[+-]?(?:\d+(?:\.\d*)?|\.\d+)'
CALL = re.compile(rb'(?:\s*q\s+/(fzFrm\d+)\s+Do\s+Q\s*)')
DRAW = re.compile(rb'\s*q\s+(?:(('+NUMBER+rb'\s+){6}cm)\s+)?/(fz(?:Frm|Img)\d+)\s+Do\s+Q\s*')
FONT_NAME = re.compile(rb'/F\d+\b')
# The leaf is produced by MuPDF Story. No literal strings, comments, inline
# images, patterns, graphics states or other named resources may be rewritten.
TOKEN = re.compile(rb'\s+|'+NUMBER+rb'|<[\da-fA-F\s]*>|\[|\]|/F\d+\b|'
                   rb'(?:BT|ET|Tf|Tm|Td|TJ|Tj|rg|RG|g|G|k|K|cm|re|m|l|h|W|n|q|Q)\b')
FORM_KEYS = {'Type','Subtype','FormType','BBox','Matrix','Resources','Length','Filter','DecodeParms'}


def _ref(doc, owner, key):
    kind, value = doc.xref_get_key(owner, key)
    return int(value.split()[0]) if kind == 'xref' else 0


def _numbers(doc, owner, key, count):
    kind, value = doc.xref_get_key(owner, key)
    if key == 'Matrix' and kind == 'null':
        return [b'1', b'0', b'0', b'1', b'0', b'0']
    if kind != 'array':
        return None
    values = value[1:-1].encode().split()
    if len(values) == count and all(re.fullmatch(NUMBER, v) for v in values):
        return values


def _flatten(doc, root):
    """Retain each original CTM and clipping rectangle. Return font-name slots."""
    parts, slots, images = [], {}, {}
    visits = 0

    def visit(xref, depth):
        nonlocal visits
        visits += 1
        if (not xref or depth > 12 or visits > 8000 or
                doc.xref_get_key(xref, 'Subtype') != ('name','/Form') or
                not set(doc.xref_get_keys(xref)) <= FORM_KEYS):
            return False
        bbox = _numbers(doc, xref, 'BBox', 4)
        matrix = _numbers(doc, xref, 'Matrix', 6)
        if not bbox or not matrix:
            return False
        stream = doc.xref_stream(xref).strip()
        if depth:
            x,y,r,b = bbox
            parts.append(b'q '+b' '.join(matrix)+b' cm '+b' '.join(
                (x,y,b'm',r,y,b'l',r,b,b'l',x,b,b'l h W n\n')))
        if stream == b'/fullpage Do':
            if not visit(_ref(doc,xref,'Resources/XObject/fullpage'), depth+1):
                return False
        elif DRAW.match(stream):
            start = 0
            for match in DRAW.finditer(stream):
                if match.start() != start:
                    return False
                obj = _ref(doc,xref,'Resources/XObject/'+match[3].decode())
                if match[3].startswith(b'fzImg'):
                    if not obj or doc.xref_get_key(obj,'Subtype') != ('name','/Image'):
                        return False
                    name = images.setdefault(obj,b'/I%d' % len(images))
                    parts.append(b'q '+(match[1] or b'')+b' '+name+b' Do Q\n')
                elif match[1] or not visit(obj,depth+1):
                    return False
                start = match.end()
            if start != len(stream):
                return False
        elif depth >= 2 and b'BT' in stream and len(stream) < 256000:
            start = 0
            for token in TOKEN.finditer(stream):
                if token.start() != start:
                    return False
                start = token.end()
            if start != len(stream):
                return False
            mapped = {}
            for name in set(FONT_NAME.findall(stream)):
                font = _ref(doc, xref, 'Resources/Font/'+name[1:].decode())
                if not font:
                    return False
                mapped[name] = slots.setdefault(font, b'/T%d' % len(slots))
            parts.append(FONT_NAME.sub(lambda m:mapped[m[0]], stream)+b'\n')
        else:
            return False
        if depth:
            parts.append(b'Q\n')
        return True

    if visit(root,0) and slots:
        return b''.join(parts), slots, images


def _clone_dict(doc, owner, key):
    kind, value = doc.xref_get_key(owner,key)
    if kind == 'xref':
        value = doc.xref_object(int(value.split()[0]), compressed=True)
    elif kind != 'dict':
        return 0
    copy = doc.get_new_xref()
    doc.update_object(copy,value)
    return copy


def _font_signature(doc, ref):
    def field(owner, key):
        kind,value = doc.xref_get_key(owner,key)
        if kind == 'xref':
            index = int(value.split()[0])
            if doc.xref_is_stream(index):
                return hashlib.sha256(doc.xref_stream(index)).digest()
            return doc.xref_object(index,compressed=True)
        return kind,value
    descendants = doc.xref_get_key(ref,'DescendantFonts')[1]
    match = re.fullmatch(r'\[(\d+) 0 R\]', descendants)
    if not match:
        return None
    cid = int(match[1])
    descriptor = _ref(doc,cid,'FontDescriptor')
    if not descriptor:
        return None
    return (field(ref,'BaseFont'), field(ref,'Encoding'), field(ref,'ToUnicode'),
            *(field(cid,k) for k in ('Subtype','BaseFont','CIDSystemInfo','CIDToGIDMap','DW','W','DW2','W2')),
            *(field(descriptor,k) for k in ('Ascent','Descent','FontBBox','ItalicAngle','Flags')))


def _story_fonts(doc):
    # These are the full faces from the same pinned Story engine that generated
    # the historical subsets. Graft into the working copy without adding pages.
    result = {}
    with fitz.open() as sample:
        page = sample.new_page()
        for i,family in enumerate(('sans-serif','serif','monospace')):
            page.insert_htmlbox(fitz.Rect(0,i*100,500,i*100+90),
                                '<div>中文 Ab <b>Bold</b> <i>Italic</i> <b><i>Both</i></b></div>',
                                css='body{font-family:'+family+'}')
        target = fitz._as_pdf_document(doc)
        source = fitz._as_pdf_document(sample)
        for ref in {font[0] for font in page.get_fonts(full=True)}:
            sig = _font_signature(sample,ref)
            if sig:
                obj = fitz.mupdf.pdf_new_indirect(source,ref,0)
                result[sig] = fitz.mupdf.pdf_to_num(fitz.mupdf.pdf_graft_object(target,obj))
    return result


def _share_identical_streams(doc, fonts):
    seen, owners = {}, defaultdict(set)
    for font in fonts:
        kind, children = doc.xref_get_key(font,'DescendantFonts')
        match = re.fullmatch(r'\[(\d+) 0 R\]',children) if kind == 'array' else None
        if match:
            descriptor = _ref(doc,int(match[1]),'FontDescriptor')
            if descriptor:
                owners[descriptor].update(('FontFile2','FontFile3'))
        owners[font].add('ToUnicode')
    for owner, keys in owners.items():
        for key in keys:
            stream = _ref(doc,owner,key)
            if not stream or not doc.xref_is_stream(stream):
                continue
            identity = (doc.xref_object(stream,compressed=True),hashlib.sha256(doc.xref_stream_raw(stream)).digest())
            shared = seen.setdefault(identity,stream)
            if shared != stream:
                doc.xref_set_key(owner,key,'%d 0 R' % shared)


def compact_legacy_overlays(doc, reports):
    canonical, matches, retained = None, {}, set()
    changed = False
    for item in reports:
        if not item.get('translated'):
            continue
        page = doc[item['pageIndex']]
        contents = page.get_contents()
        if not contents:
            continue
        match = CALL.fullmatch(doc.xref_stream(contents[-1]))
        if not match:
            continue
        name = match[1].decode()
        root = _ref(doc,page.xref,'Resources/XObject/'+name)
        if not root or doc.xref_stream(root).strip() != b'/fullpage Do':
            continue
        flat = _flatten(doc,root)
        if not flat:
            continue
        content, slots, images = flat
        if canonical is None:
            canonical = _story_fonts(doc)
        for font in slots:
            if font not in matches:
                matches[font] = canonical.get(_font_signature(doc,font),font)
        before = layer_signature(page)
        resources = _clone_dict(doc,page.xref,'Resources')
        if not resources:
            continue
        objects = _clone_dict(doc,resources,'XObject')
        if not objects:
            continue
        form = doc.get_new_xref()
        doc.update_object(form,doc.xref_object(root,compressed=True))
        doc.update_stream(form,content)
        original = doc.xref_get_key(page.xref,'Resources')[1]
        doc.xref_set_key(resources,'XObject','%d 0 R' % objects)
        doc.xref_set_key(objects,name,'%d 0 R' % form)
        doc.xref_set_key(page.xref,'Resources','%d 0 R' % resources)
        image_refs = ' '.join('%s %d 0 R' % (slot.decode(),i) for i,slot in images.items())
        # Font subsets in some historical builds paint a few punctuation
        # glyphs differently. Retry with the exact old fonts on that page.
        for shared in (True, False):
            refs = ' '.join('%s %d 0 R' % (slot.decode(),matches[f] if shared else f) for f,slot in slots.items())
            doc.xref_set_key(form,'Resources','<</Font<<'+refs+'>>/XObject<<'+image_refs+'>>>>')
            page = doc.reload_page(page)
            if layer_signature(page) == before:
                changed = True
                retained.update(f for f in slots if not shared or matches[f]==f)
                break
        else:
            doc.xref_set_key(page.xref,'Resources',original)
            retained.update(slots)
    _share_identical_streams(doc,retained)
    return changed
