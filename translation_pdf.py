"""Build a translated copy from existing PDF text. All MuPDF objects stay with the caller."""

import hashlib
import html
import io
import math
import os
import re
import shutil
import tempfile
import unicodedata
from collections import Counter, defaultdict
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path

import fitz
from translation_layer import TranslationLayer, styled_run, fit_recording
from translation_literals import preserves_literals
from PIL import Image, ImageChops, ImageDraw


RAW_FLAGS = fitz.TEXTFLAGS_RAWDICT & ~fitz.TEXT_PRESERVE_IMAGES
MAX_PAGE_CHARS = 60000
MAX_SEGMENT_CHARS = 2400
MAX_TARGET_CHARS = 12000
MAX_PROOF_RETRIES = 16
MAX_PATCH_PIXELS = 750000
MONOSPACE = re.compile(r'courier|consolas|typewriter|mono|cmtt', re.I)
MATH_FONT = re.compile(r'cambria.?math|stix.*math|^cm(?:mi|sy|ex)|mathitalic|^symbol$', re.I)
MATH_RUN = re.compile(r'(?<!\w)(?:[A-Za-z]|\d+(?:\.\d+)?)(?:\s*(?:[+*/=^<>±×÷≤≥≈≠]|-(?=\s))\s*'
                      r'(?:[A-Za-z](?!\w)|\d+(?:\.\d+)?))+')
TECH_TOKEN = re.compile(
    r'`[^`\n]+`|(?:https?://|www\.)[^\s<>]+|[\w.+-]+@[\w.-]+\.\w+'
    r'|(?<!\w)--?[A-Za-z][\w-]*\b|\b[A-Za-z_]\w*(?:\([\w, .*&]*\)|(?:->|::)[A-Za-z_]\w*)'
    r'|\b[A-Za-z_]\w*_\w+\b|\b[a-z]+[A-Z][a-zA-Z0-9]*\b'
    r'|(?:[A-Za-z]:[\\/]|(?<!\w)/)[\w.~/\\-]+|\b\w+\.(?:py|c|cpp|h|hpp|js|sh|so|exe|pdf)\b'
    r'|\b0[xX][\da-fA-F]+\b|\b\d+(?:[.:-]\d+)*\b')
INLINE_TECH_TOKEN = re.compile(TECH_TOKEN.pattern,re.ASCII)
CODE_LINE = re.compile(r'^\s*(?:#\s*(?:include|define)|(?:def|import|class|return|typedef)\s+\w.*[:;{]'
                       r'|(?:if|while|for|switch)\s*\(|(?:(?:const|static|unsigned|int|char|long|auto)\s+){0,4}'
                       r'[*&]*\w+\s*(?:[+*/-]?=|->).*;\s*$'
                       r'|(?:\$|>>>)\s+\S)')
LANG_SCRIPTS = {
    'zh':'han', 'chinese':'han', '中文':'han', '汉语':'han', '简体中文':'han', '繁體中文':'han',
    'ja':'japanese', 'japanese':'japanese', '日语':'japanese', '日本語':'japanese',
    'ko':'korean', 'korean':'korean', '韩语':'korean', 'ru':'cyrillic', 'uk':'cyrillic',
    'bg':'cyrillic', 'russian':'cyrillic', '俄语':'cyrillic', 'el':'greek', 'ar':'arabic', 'fa':'arabic',
    'he':'hebrew', 'hi':'devanagari', 'th':'thai', 'en':'latin', 'english':'latin', '英语':'latin',
    '英文':'latin', 'de':'latin', 'fr':'latin', 'es':'latin', 'it':'latin', 'pt':'latin',
    'nl':'latin', 'pl':'latin', 'sv':'latin', 'tr':'latin', 'vi':'latin', 'id':'latin', 'la':'latin',
}


def _script(c):
    name = unicodedata.name(c, '')
    if name.startswith(('CJK ', 'IDEOGRAPHIC ', 'KANGXI ')):
        return 'han'
    if 'KATAKANA' in name or 'HIRAGANA' in name:
        return 'kana'
    return name.split(' ', 1)[0].lower() if c.isalpha() else ''


def _source_script(language):
    key = str(language).strip().lower().replace('_', '-')
    return LANG_SCRIPTS.get(key, LANG_SCRIPTS.get(key.split('-')[0], ''))


def _matches_script(c, script):
    actual = _script(c)
    if script == 'japanese':
        return actual in ('han', 'kana')
    if script == 'korean':
        return actual in ('han', 'hangul')
    return not script or actual == script


def _box(rect):
    return all(math.isfinite(v) and abs(v) <= 1000000 for v in rect) and not rect.is_empty


def _union(rects):
    box = fitz.Rect(rects[0])
    for rect in rects[1:]:
        box |= rect
    return box


def _key(c, origin):
    return c, round(origin[0], 1), round(origin[1], 1)


def _text_key(s):
    return ''.join(c for c in unicodedata.normalize('NFKC', s) if not c.isspace() and c != '\u00ad')


@dataclass(eq=False)
class _Glyph:
    c: str
    origin: tuple
    rect: object
    size: float
    color: int
    flags: int
    protected_font: bool
    kind: str


@dataclass(eq=False)
class _Unit:
    lines: list
    text: str
    context: str
    block: int
    full: bool
    direction_ok: bool
    id: str = ''
    rects: list = field(default_factory=list)

    protected_tokens: list = field(default_factory=list)
    rotation: int = 0
    body_style: object = None

    @property
    def first(self):
        return self.lines[0][0]

    def glyphs(self):
        return [g for line in self.lines for g in line if not g.c.isspace()]


def _copy_page(page):
    # FreeText and other annotation appearances are included in ordinary rawdict extraction.
    # An isolated page also permits crop-relative operations at zero rotation without touching the reader.
    doc = fitz.open()
    try:
        doc.insert_pdf(page.parent, from_page=page.number, to_page=page.number, links=False, annots=False)
        if doc[0].rotation:
            doc[0].set_rotation(0)
        return doc
    except BaseException:
        doc.close()
        raise


@contextmanager
def _content_page(page):
    if not page.rotation and not page.annot_xrefs():
        # Common case, including textless scans. Extraction must not duplicate
        # the page's potentially very large compressed images merely to read text.
        yield page
    else:
        with _copy_page(page) as isolated:
            yield isolated[0]


def _paint_kinds(page):
    traces = page.get_texttrace()
    painted_images = [(i, fitz.Rect(b)) for i, (name, b) in enumerate(page.get_bboxlog()) if name == 'fill-image']
    kinds = {}
    complex_order = len(traces) * len(painted_images) > 300000
    for span in traces:
        hidden = span['type'] == 3 or span.get('opacity', 1) <= .01
        box = fitz.Rect(span['bbox'])
        if not hidden and not complex_order:
            hidden = any(i > span['seqno'] and image.contains(box) for i, image in painted_images)
        kind = 'ocr' if hidden else ('unknown' if complex_order else 'native')
        for unicode_value, _, origin, _ in span['chars']:
            if 0 <= unicode_value <= 0x10ffff:
                key = _key(chr(unicode_value), origin)
                if key in kinds and kinds[key] != kind:
                    kinds[key] = 'unknown'
                else:
                    kinds[key] = kind
    return kinds


def _protected_mask(glyphs, text, script, layout_version=1):
    mono_prose = False
    if layout_version >= 3 and script == 'latin' and all(g.protected_font or g.c.isspace() for g in glyphs):
        from translation_quality import EN_CUES
        words = re.findall(r'[A-Za-z]+',text.lower())
        mono_prose = (len(words) >= 5 and len(EN_CUES.intersection(words)) >= 2
                      and not re.search(r'[{};=]|^\s*(?:[#$*/>]|select\b|case\b|assert\b)',text,re.I)
                      and not CODE_LINE.search(text))
    protected = [(g.protected_font and not mono_prose) or (g.c.isalpha() and not _matches_script(g.c, script)) for g in glyphs]
    if script == 'han' and any(_script(g.c) == 'kana' for g in glyphs):
        for m in re.finditer(r'[\u3040-\u30ff\u3400-\u9fff]+', text):
            if any(_script(c) == 'kana' for c in m.group()):
                protected[m.start():m.end()] = [True] * len(m.group())
    for pattern in (INLINE_TECH_TOKEN if layout_version >= 3 else TECH_TOKEN, MATH_RUN):
        for match in pattern.finditer(text):
            if pattern is INLINE_TECH_TOKEN and '(' in match.group() and not match.group().startswith('`'):
                # A parenthetical explanation attached to a word is ordinary prose.
                inside = match.group().partition('(')[2].rstrip(')')
                if len(re.findall(r'[A-Za-z]+',inside)) >= 4 and re.search(r'\b(?:the|when|that|which|is|are|of)\b',inside,re.I):
                    continue
            protected[match.start():match.end()] = [True] * len(match.group())
    return protected


class _CellRules:
    """Index axis-aligned table rules so adjacent cells cannot share a paragraph."""
    def __init__(self, page):
        self.vertical, self.horizontal = defaultdict(list), []
        indexed = 0
        strokes = sum(kind == 'stroke-path' for kind, _ in page.get_bboxlog())
        if not 0 < strokes <= 4096:
            return
        for drawing in page.get_cdrawings():
            if 's' not in drawing['type']:
                continue
            for item in drawing['items']:
                if item[0] == 're':
                    x,y,r,b = item[1]
                    edges = ((x,y,x,b),(r,y,r,b),(x,y,r,y),(x,b,r,b))
                elif item[0] == 'l':
                    edges = [(*item[1],*item[2])]
                else:
                    continue
                for x,y,r,b in edges:
                    if abs(x-r) < .2 and 4 < abs(y-b) <= 10000:
                        y,b = sorted((y,b))
                        for slot in range(int(y//32),int(b//32)+1):
                            self.vertical[slot].append((x,y,b))
                            indexed += 1
                    elif abs(y-b) < .2 and abs(x-r) > 4:
                        self.horizontal.append((y,min(x,r),max(x,r)))
            if len(self.horizontal)>4096 or indexed>32000:
                break

    def columns(self, glyphs):
        if not glyphs:
            return []
        y=(glyphs[0].rect.y0+glyphs[0].rect.y1)/2
        return sorted(x for x,t,b in self.vertical.get(int(y//32),()) if t<y<b)

    def separates(self, a, b):
        top,bottom = a.rects[-1], b.rects[0]
        return any(top.y0+top.height/2 < y < bottom.y0+bottom.height/2
                   and min(top.x1,bottom.x1,right)>max(top.x0,bottom.x0,left)
                   for y,left,right in self.horizontal)


def _line_parts(line, glyphs, block, script, layout_version, rules):
    text = ''.join(g.c for g in glyphs)
    if not text.strip() or (not any(g.protected_font for g in glyphs) and CODE_LINE.search(text)):
        return []
    if layout_version >= 2:
        return _paragraph_parts(line, glyphs, block, script, rules.columns(glyphs), layout_version)
    protected = _protected_mask(glyphs, text, script)
    parts, start = [], 0
    dx, dy = line.get('dir', (1, 0))
    direction_ok = dx > .995 and abs(dy) < .01 and not line.get('wmode')
    while start < len(glyphs):
        if protected[start]:
            start += 1
            continue
        end = start + 1
        style = glyphs[start]
        while end < len(glyphs) and not protected[end] and end - start < MAX_SEGMENT_CHARS:
            g = glyphs[end]
            if (g.kind != style.kind and not g.c.isspace() or abs(g.size - style.size) > max(1, style.size * .15)
                    or g.color != style.color):
                break
            end += 1
        chars = glyphs[start:end]
        while chars and chars[-1].c.isspace():
            chars = chars[:-1]
        begin = next((k for k, g in enumerate(chars) if not g.c.isspace()), len(chars))
        chars = chars[begin:]
        value = ''.join(g.c for g in chars)
        if chars and any(c.isalpha() and _matches_script(c, script) for c in value):
            full = not any(protected) and value == text.strip()
            parts.append(_Unit([chars], value, text.strip()[:MAX_SEGMENT_CHARS], block, full, direction_ok,
                               rects=[_union([g.rect for g in chars])]))
        start = end
    return parts


def _paragraph_parts(line, glyphs, block, script, columns, layout_version):
    # MuPDF may put a table row or several columns in one native line.
    # Split at physical gaps before protecting literals, never at ordinary word spaces.
    groups = [[]]
    previous = None
    rule_index = 0
    # A complete code statement beside prose is a separate block.
    literal_breaks = set()
    for span in re.finditer('1+', ''.join('1' if g.protected_font else '0' for g in glyphs)):
        literal = ''.join(g.c for g in glyphs[span.start():span.end()]).strip()
        if CODE_LINE.search(literal) or literal.endswith(';'):
            literal_breaks.update((span.start(),span.end()))
    for i,g in enumerate(glyphs):
        if i in literal_breaks and groups[-1]:
            groups.append([])
            previous = None
        if not g.c.isspace():
            crossed = False
            center = (g.rect.x0+g.rect.x1)/2
            while rule_index < len(columns) and columns[rule_index] < center:
                crossed = True
                rule_index += 1
            gap_limit = 2.4 if line.get('joinedProse') else 1.6
            if previous and (crossed or g.rect.x0 - previous.rect.x1 > gap_limit * max(previous.size, g.size)
                             or g.kind != previous.kind or len(groups[-1]) >= MAX_SEGMENT_CHARS):
                groups.append([])
            previous = g
        groups[-1].append(g)
    result = []
    dx, dy = line.get('dir', (1, 0))
    for chars in groups:
        while chars and chars[-1].c.isspace():
            chars.pop()
        begin = next((i for i, g in enumerate(chars) if not g.c.isspace()), len(chars))
        chars = chars[begin:]
        value = ''.join(g.c for g in chars)
        mask = _protected_mask(chars, value, script, layout_version)
        if not any(g.c.isalpha() and not kept for g, kept in zip(chars, mask)):
            continue
        if CODE_LINE.search(value):
            continue
        tokens = []
        for m in re.finditer('1+', ''.join('1' if kept else '0' for kept in mask)):
            literal = value[m.start():m.end()].strip()
            if literal:
                tokens.append(literal)
        unit = _Unit([chars], value, value, block, len(groups) == 1,
                            dx > .995 and abs(dy) < .01 and not line.get('wmode'),
                            rects=[_union([g.rect for g in chars])], protected_tokens=tokens)
        if layout_version >= 3:
            # A function name or an "Important:" lead-in can have its own face.
            # Compare and typeset the paragraph using its body style.
            style = lambda g: (round(g.size,1), g.color, g.flags & (4|16))
            body = [g for g,kept in zip(chars,mask) if g.c.isalpha() and not kept]
            dominant = Counter(map(style,body)).most_common(1)[0][0]
            unit.body_style = next(g for g in body if style(g) == dominant)
            if abs(dx) < .01 and abs(dy) > .995 and not line.get('wmode'):
                unit.rotation = 90 if dy < 0 else 270
        result.append(unit)
    return result


def _mergeable(a, b):
    first, second = a.body_style or a.first, b.body_style or b.first
    x, y, size = a.rects[-1], b.rects[0], first.size
    # A hanging callout can be a short highlighted label plus body text on
    # its first line, with the indented continuation in a new PDF block.
    hanging = (a.body_style and len(a.lines) == 1 and b.block == a.block+1
               and (a.first.color != first.color or abs(a.first.size-first.size) > .5)
               and not re.search(r'[.!?。！？:]$',a.text) and 0 < y.x0-x.x0 <= 4*size)
    continuation = (a.body_style and b.block == a.block+1 and abs(y.x0-x.x0) <= size
                    and re.search(r'(?:\b(?:and|or|by|the|of|with|using|through|to)|[,，])$',a.text,re.I)
                    and re.match(r'[a-z]',b.text) and ' ' in b.text)
    same_face = ((first.flags & (4|16)) == (second.flags & (4|16)) if a.body_style
                 else first.flags == second.flags)
    return (a.full and b.full and (a.block == b.block or hanging or continuation) and a.direction_ok and b.direction_ok
            and a.first.kind == b.first.kind and first.color == second.color
            and same_face and abs(size - second.size) < max(.4, size * .08)
            and size * .45 < y.y0 - x.y0 < size * 2 and (abs(y.x0 - x.x0) <= size * 2 or hanging)
            and min(x.x1, y.x1) > max(x.x0, y.x0) and len(a.text) + len(b.text) < MAX_SEGMENT_CHARS)


def _prose_lines(lines):
    """Reassemble justified visual lines split by MuPDF into separate words.

    Require an adjacent wrapping line across the gap in the same native block.
    Separate columns, list markers and freestanding table entries keep their lanes.
    """
    groups = []
    for line in lines:
        spans = line['spans']
        if not spans or not spans[0]['chars']:
            continue
        baseline = spans[0]['origin'][1]
        if (groups and tuple(line['dir']) == (1,0) and not line.get('wmode')
                and tuple(groups[-1][-1]['dir']) == (1,0)
                and abs(groups[-1][-1]['spans'][0]['origin'][1] - baseline) < .35
                and line['bbox'][0] >= groups[-1][-1]['bbox'][2] - .35):
            groups[-1].append(line)
        else:
            groups.append([line])
    for index, row in enumerate(groups):
        if len(row) > 128:
            yield from row
            continue
        current = row[0]
        neighbors = []
        for n in (index-1, index+1):
            if 0 <= n < len(groups) and len(groups[n]) <= 128:
                neighbors.extend(groups[n])
        for fragment in row[1:]:
            a,b = current['bbox'],fragment['bbox']
            size = current['spans'][-1]['size']
            gap = b[0] - a[2]
            witness = any(other['bbox'][0] < a[2]-size and other['bbox'][2] > b[0]+size
                          and abs(other['spans'][0]['origin'][1]-fragment['spans'][0]['origin'][1]) <= 1.65*size
                          for other in neighbors)
            prefix = ''.join(c['c'] for s in current['spans'] for c in s['chars']).strip()
            if (gap > 2.1*size or not witness or re.fullmatch(r'[•●▪‣]|[\d.]+[.)]?',prefix)):
                yield current
                current = fragment
                continue
            spans = list(current['spans'])
            if prefix and not spans[-1]['chars'][-1]['c'].isspace() and gap > size*.12:
                last = spans[-1]
                prev = last['chars'][-1]
                space = dict(prev,c=' ',bbox=(a[2],prev['bbox'][1],b[0],prev['bbox'][3]))
                spans[-1] = dict(last,chars=last['chars']+[space])
            current = dict(current,spans=spans+fragment['spans'],bbox=tuple(fitz.Rect(a)|fitz.Rect(b)),joinedProse=True)
        yield current


def _analyse(page, language, page_index, layout_version=3):
    blocks = page.get_text('rawdict', flags=RAW_FLAGS)['blocks']
    count = sum(len(s['chars']) for b in blocks for line in b.get('lines', []) for s in line['spans'])
    if count > MAX_PAGE_CHARS:
        return [], [], 'page-text-budget'
    if not count:
        return [], [], 'no-text-layer'
    kinds, script = _paint_kinds(page), _source_script(language)
    units, all_chars = [], []
    rules = _CellRules(page) if layout_version >= 2 else None
    after_bullet = False
    for block in blocks:
        lines = block.get('lines', [])
        for line in (_prose_lines(lines) if layout_version >= 3 else lines):
            chars = []
            for span in line['spans']:
                size, flags = span['size'], span['flags']
                protected_font = bool(flags & 8 or MONOSPACE.search(span['font']) or MATH_FONT.search(span['font']))
                for c in span['chars']:
                    rect, ch, origin = fitz.Rect(c['bbox']), c['c'], tuple(c['origin'])
                    if not _box(rect) or len(ch) != 1 or not 0 < size <= 1000:
                        continue
                    chars.append(_Glyph(ch, origin, rect, size, span['color'], flags, protected_font,
                                        kinds.get(_key(ch, origin), 'unknown')))
            all_chars.extend(g for g in chars if not g.c.isspace())
            parts = _line_parts(line, chars, block['number'], script, layout_version, rules)
            if not parts and rules:
                # Some PDFs paint each bullet separately from its item's words.
                after_bullet = after_bullet or bool(re.fullmatch(r'\s*(?:[•●▪‣]|\d+[.)])\s*',''.join(g.c for g in chars)))
            for unit in parts:
                starts_item = layout_version >= 2 and re.match(r'^(?:[•●▪‣]|\d+[.)]|\([a-z0-9]+\))\s*', unit.text)
                if units and not starts_item and not after_bullet and _mergeable(units[-1], unit) and not (rules and rules.separates(units[-1], unit)):
                    old = units[-1]
                    sep = '' if script in ('han', 'japanese') or (layout_version >= 3 and old.text.endswith('-')) else ' '
                    old.text += sep + unit.text
                    old.context = old.text
                    old.lines.extend(unit.lines)
                    old.rects.extend(unit.rects)
                    old.protected_tokens.extend(unit.protected_tokens)
                    if layout_version >= 3:
                        old.block = unit.block
                else:
                    units.append(unit)
                after_bullet = False
    for index, unit in enumerate(units):
        loc = ','.join('%.2f' % v for rect in unit.rects for v in rect)
        digest = hashlib.sha256((unit.text + '\n' + loc).encode('utf-8')).hexdigest()[:12]
        unit.id = 'p%d-s%d-%s' % (page_index + 1, index + 1, digest)
    return units, all_chars, None if units else 'no-source-text'


def extract_page(page, source_language, layout_version=3):
    """Return stable segment IDs, plain text and rotated normalized XYWH boxes. Never run OCR."""
    with _content_page(page) as local:
        units, _, _ = _analyse(local, source_language, page.number, layout_version)
    matrix, bounds = page.rotation_matrix, page.rect
    result = []
    for unit in units:
        rects = []
        for rect in unit.rects:
            r = (rect * matrix) & bounds
            rects.append([r.x0 / bounds.width, r.y0 / bounds.height, r.width / bounds.width, r.height / bounds.height])
        result.append({'id':unit.id, 'pageIndex':page.number, 'text':unit.text, 'rects':rects,
                       'context':unit.context, 'kind':unit.first.kind, 'fontSize':round(unit.first.size, 3),
                       'protectedTokens':unit.protected_tokens})
    if layout_version >= 3:
        for index, segment in enumerate(result):
            if index:
                segment['before'] = result[index-1]['text'][-180:]
            if index+1 < len(result):
                segment['after'] = result[index+1]['text'][:180]
    return result


def attach_prior_gaps(segments, previous, skipped):
    """Flag a previously missed source clause only within its matching physical passage."""
    reasons = {item['id']:item['reason'] for item in skipped}
    for old in previous:
        if old['id'] not in reasons or not old['rects']:
            continue
        x,y,w,h = old['rects'][0]
        cx,cy = x+w/2,y+h/2
        key = _text_key(old['text'])
        matches = [s for s in segments if any(a <= cx <= a+c and b <= cy <= b+d for a,b,c,d in s['rects'])
                   and key in _text_key(s['text'])]
        if len(matches) == 1:
            gaps = matches[0].setdefault('priorGaps',[])
            if len(gaps) < 6:
                gaps.append({'source':old['text'][:240], 'reason':reasons[old['id']]})


class _Grid:
    def __init__(self, glyphs):
        self.cells = defaultdict(list)
        self.large = []
        for glyph in glyphs:
            cells = self._cells(glyph.rect)
            if cells is None:
                self.large.append(glyph)
            else:
                for cell in cells:
                    self.cells[cell].append(glyph)

    @staticmethod
    def _cells(r):
        x0, y0, x1, y1 = [int(math.floor(v / 36)) for v in r]
        if (x1-x0+1)*(y1-y0+1) > 512:
            return None
        return ((x, y) for x in range(x0, x1+1) for y in range(y0, y1+1))

    def near(self, rect):
        cells = self._cells(rect)
        if cells is None:
            return set(self.large).union(*(set(group) for group in self.cells.values()))
        return set(self.large).union(*(self.cells.get(cell, ()) for cell in cells))


def _redact_seeds(unit, grid):
    own = set(unit.glyphs())
    seeds = []
    for line, rect in zip(unit.lines, unit.rects):
        chars = [g for g in line if not g.c.isspace()]
        others = [g.rect for g in grid.near(rect) if g not in own]
        low, high = max(g.rect.y0 for g in chars), min(g.rect.y1 for g in chars)
        for fraction in (.5, .32, .68):
            y = low + (high-low)*fraction
            strip = fitz.Rect(rect.x0 + .015, y - .015, rect.x1 - .015, y + .015)
            if (high-low > .1 and not strip.is_empty and all(strip.intersects(g.rect) for g in chars)
                    and not any(strip.intersects(b) for b in others)):
                seeds.append(strip)
                break
        else:
            for g in chars:
                r = g.rect
                for xf, yf in ((.5,.5),(.25,.35),(.75,.35),(.25,.7),(.75,.7),(.5,.2),(.5,.8)):
                    x, y = r.x0 + r.width*xf, r.y0 + r.height*yf
                    dot = fitz.Rect(x-.015, y-.015, x+.015, y+.015)
                    if not any(dot.intersects(b) for b in others):
                        seeds.append(dot)
                        break
                else:
                    return []
    return seeds


def _target_bounds(page):
    rects = [fitz.Rect(c['bbox']) for b in page.get_text('rawdict', flags=RAW_FLAGS)['blocks']
             for line in b.get('lines', []) for s in line['spans'] for c in s['chars'] if not c['c'].isspace()]
    return _union(rects) if rects else None


def _force_wrap(text, width):
    # Story 1.24 can report that an unbroken Western word fits even as the word
    # overflows horizontally. Break only between grapheme-like clusters.
    def split_word(m):
        clusters = []
        for c in m.group():
            if clusters and (unicodedata.combining(c) or c in ('\u200d','\ufe0f') or clusters[-1].endswith('\u200d')):
                clusters[-1] += c
            else:
                clusters.append(c)
        return '\n'.join(''.join(clusters[i:i+width]) for i in range(0,len(clusters),width))
    return re.sub(r'\S+', split_word, text)


def _render_target(unit, target, language, box, compact=False):
    if not _box(box) or min(box.width, box.height) <= .1:
        return None
    style = unit.body_style or unit.first
    size = style.size
    css = ('body,div { margin:0; padding:0; line-height:1.04; font-size:%.3fpt; color:#%06x; '
           'font-family:%s; font-weight:%s; font-style:%s; }' %
           (size, style.color & 0xffffff, 'serif' if style.flags & 4 else 'sans-serif',
            'bold' if style.flags & 16 else 'normal', 'italic' if style.flags & 2 else 'normal'))
    lang = language if re.fullmatch(r'[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*', str(language)) else ''
    key = _text_key(target)
    for force_wrap in (False, True):
        w, h, text = box.width, box.height, target
        if force_wrap:
            width = max(1, min(180, int(math.sqrt(len(key) * w/h * 1.65))))
            text = _force_wrap(target, width)
            # Compose at normal reading size, then scale the complete vector form.
            # This also handles page-size and text-height rounding at sub-point sizes.
            w = max(80, size * (width+3) * 1.4)
            h = max(80, w * min(8, box.height/box.width), size*(text.count('\n')+3)*1.5)
        content = '<br>'.join(html.escape(x) for x in text.splitlines())
        if (unit.body_style and unit.first.color != style.color and re.match(r'^[^:\n]{1,24}:',unit.text)
                and not force_wrap):
            label = re.match(r'^([^:：\n]{1,24}[:：])',text)
            if label:
                content = '<span style="color:#%06x;font-weight:bold">%s</span>%s' % (
                    unit.first.color & 0xffffff,html.escape(label[1]),
                    '<br>'.join(html.escape(x) for x in text[label.end():].split('\n')))
        markup = '<div lang="%s">%s</div>' % (lang, content)
        pad = max(3, size*1.5)
        if compact:
            run = styled_run(markup, css, fitz.Rect(pad, pad, pad+w, pad+h),
                             fitz.Rect(0, 0, w+2*pad, h+2*pad), fitz.Rect(0, 0, box.width, box.height),
                             force_wrap, _text_key, key)
            if run is not None:
                return run
            continue
        with fitz.open() as draft:
            frame = draft.new_page(width=w+2*pad, height=h+2*pad)
            rect = fitz.Rect(pad,pad,pad+w,pad+h)
            remaining, _ = frame.insert_htmlbox(rect, markup, css=css, scale_low=0)
            if remaining < 0 or _text_key(frame.get_text()) != key:
                continue
            ink = _target_bounds(frame)
            if ink is None:
                continue
            # Font ascenders and descenders can exceed a Story's nominal line box.
            # Include their real extents before placing the fragment in the source frame.
            clip = (ink + (-.03,-.03,.03,.03)) if force_wrap else rect | (ink + (-.03,-.03,.03,.03))
            factor = min(box.width/clip.width, box.height/clip.height)
            destination = fitz.Rect(0,0,clip.width*factor,clip.height*factor)
            with fitz.open() as out:
                page = out.new_page(width=box.width, height=box.height)
                page.show_pdf_page(destination, draft, clip=clip)
                if _text_key(page.get_text()) != key:
                    continue
                # This pinned version uses MuPDF's own subsetter without fontTools.
                out.subset_fonts()
                return out.tobytes(garbage=4, deflate=True)
    if compact:
        # Unusual script shaping can differ between a Story display list and
        # its PDF text extraction. Preserve the original verified fallback.
        fragment = _render_target(unit, target, language, box)
        if fragment:
            with fitz.open('pdf', fragment) as old:
                return old[0].get_displaylist(annots=False)
    return None


def _scan_patch(page, unit, grid):
    patches, own = [], set(unit.glyphs())
    for glyphs, line_box in zip(unit.lines, unit.rects):
        clipped = (line_box + (-1.5, -1.5, 1.5, 1.5)) & page.rect
        scale = 2
        if not _box(clipped) or math.ceil(clipped.width * scale + 1)*math.ceil(clipped.height * scale + 1) > MAX_PATCH_PIXELS:
            return None
        pix = page.get_pixmap(matrix=fitz.Matrix(scale, scale), clip=clipped, alpha=False, annots=False)
        w, h = pix.width, pix.height
        if min(w, h) < 4:
            return None
        pixels = Image.frombytes('RGB', (w, h), pix.samples)
        edge = list(pixels.crop((0,0,w,1)).getdata()) + list(pixels.crop((0,h-1,w,h)).getdata())
        edge += list(pixels.crop((0,0,1,h)).getdata()) + list(pixels.crop((w-1,0,w,h)).getdata())
        bg = Counter(edge).most_common(1)[0][0]
        if any(max(abs(a-b) for a,b in zip(color,bg)) > 5 for color in edge):
            return None
        delta = ImageChops.difference(pixels, Image.new('RGB', pixels.size, bg))
        r,g,b = delta.split()
        strength = ImageChops.lighter(r, ImageChops.lighter(g,b))
        ink = strength.point(lambda x: 255 if x > 3 else 0)
        allowed = Image.new('L', pixels.size)
        brush = ImageDraw.Draw(allowed)
        def local_rect(rect):
            return (math.floor(rect.x0*scale)-pix.x, math.floor(rect.y0*scale)-pix.y,
                    math.ceil(rect.x1*scale)-1-pix.x, math.ceil(rect.y1*scale)-1-pix.y)
        for glyph in glyphs:
            if not glyph.c.isspace():
                brush.rectangle(local_rect(glyph.rect), fill=255)
        if ImageChops.subtract(ink, allowed).getbbox():
            return None
        for other in grid.near(clipped):
            if other not in own and other.rect.intersects(clipped):
                a, b, c, e = local_rect(other.rect & clipped)
                if ink.crop((a, b, c+1, e+1)).getbbox():
                    return None
        count = ink.histogram()[255]
        if count < 3 or count > w*h*.52:
            return None
        # A long unbroken rule or a second ink color can belong to a table or drawing.
        threshold = max(8, math.ceil(max(g.rect.width for g in glyphs) * scale * 1.75))
        row_pattern = re.compile(b'\xff{%d,}' % threshold)
        data = ink.tobytes()
        if any(row_pattern.search(data[y*w:(y+1)*w]) for y in range(h)):
            return None
        sample = pixels.resize((min(w,160), min(h,72)), Image.Resampling.NEAREST)
        colors = [tuple(c-b0 for c,b0 in zip(point,bg)) for point in sample.getdata()]
        peak = max(colors, key=lambda v: sum(c*c for c in v))
        norm = sum(c*c for c in peak)
        if norm < 180:
            return None
        for color in colors:
            ratio = sum(a*b0 for a,b0 in zip(color,peak)) / norm
            if max(abs(a-ratio*b0) for a,b0 in zip(color,peak)) > 15:
                return None
        # Restore the anti-aliased edge pixels too, within verified source character boxes.
        alpha = ImageChops.multiply(allowed, strength.point(lambda value: 255 if value else 0))
        rgba = Image.new('RGBA', pixels.size, bg + (0,)); rgba.putalpha(alpha)
        stream = io.BytesIO(); rgba.save(stream, format='PNG')
        patches.append((fitz.Rect(pix.x/scale, pix.y/scale, (pix.x+w)/scale, (pix.y+h)/scale), stream.getvalue()))
    return patches


@dataclass
class _Replacement:
    unit: _Unit
    box: object
    pdf: object  # shared-font display list, or a standalone PDF for legacy reflow
    seeds: list
    patches: list


def _would_cover_text(pdf, box, other_glyphs):
    # The target has its own transparent vector page. Test actual new ink rather than
    # treating the entire paragraph rectangle as opaque, particularly between lines.
    if not other_glyphs:
        return False
    @contextmanager
    def target_view():
        if isinstance(pdf, fitz.DisplayList):
            yield pdf
        else:
            with fitz.open('pdf', pdf) as doc:
                yield doc[0]
    with target_view() as page:
        for glyph in other_glyphs:
            part = glyph.rect & box
            if part.width < .16 or part.height < .16:
                continue
            local = part + (-box.x0, -box.y0, -box.x0, -box.y0)
            pix = page.get_pixmap(matrix=fitz.Matrix(2,2), clip=local, alpha=True)
            if pix.width and pix.height and any(pix.samples[3::4]):
                return True
    return False


def _prepare(page, unit, target, target_language, grid, compact):
    if not (unit.direction_ok or unit.rotation) or unit.first.kind not in ('native', 'ocr'):
        return None, 'unsupported-text-geometry'
    if (not isinstance(target, str) or not target.strip() or len(target) > MAX_TARGET_CHARS
            or any(ord(c) < 32 and c not in '\t\r\n' for c in target) or '\ufffd' in target):
        return None, 'invalid-target'
    seeds = _redact_seeds(unit, grid)
    if not seeds:
        return None, 'protected-text-overlap'
    box = _union(unit.rects) & page.rect
    target = target.strip()
    if unit.rotation:
        horizontal = fitz.Rect(0,0,box.height,box.width)
        pdf = _render_target(unit,target,target_language,horizontal,compact)
        if pdf and compact:
            bounds = fitz.Rect(0, 0, box.width, box.height)
            pdf = fit_recording(pdf, horizontal, bounds, bounds, unit.rotation)
        elif pdf:
            with fitz.open('pdf',pdf) as src, fitz.open() as out:
                rotated = out.new_page(width=box.width,height=box.height)
                rotated.show_pdf_page(rotated.rect,src,rotate=unit.rotation)
                pdf = out.tobytes(garbage=3,deflate=True)
    else:
        pdf = _render_target(unit,target,target_language,box,compact)
    if not pdf:
        return None, 'target-text-unrenderable'
    others = [g for g in grid.near(box) - set(unit.glyphs()) if g.rect.intersects(box)]
    if _would_cover_text(pdf, box, others):
        # Adjacent lines' font boxes often overlap by a point or two. Refit
        # inside the free band and prove clearance again using actual target ink.
        if unit.body_style is None or unit.rotation:
            return None, 'protected-text-overlap'
        top, bottom = box.y0, box.y1
        for g in others:
            if g.rect.y0 <= box.y0 < g.rect.y1:
                top = max(top,g.rect.y1+.05)
            elif g.rect.y0 < box.y1 <= g.rect.y1:
                bottom = min(bottom,g.rect.y0-.05)
        if bottom-top < max(2, box.height*.45) or (top,bottom) == (box.y0,box.y1):
            return None, 'protected-text-overlap'
        box = fitz.Rect(box.x0,top,box.x1,bottom)
        pdf = _render_target(unit,target,target_language,box,compact)
        if not pdf or _would_cover_text(pdf,box,others):
            return None, 'protected-text-overlap'
    patches = []
    if unit.first.kind == 'ocr':
        patches = _scan_patch(page, unit, grid)
        if not patches:
            return None, 'unsafe-ocr-background'
    return _Replacement(unit, box, pdf, seeds, patches), None


def _erase(page, replacements):
    for item in replacements:
        for rect in item.seeds:
            page.add_redact_annot(rect, fill=False, cross_out=False)
    if not page.apply_redactions(images=fitz.PDF_REDACT_IMAGE_NONE, graphics=fitz.PDF_REDACT_LINE_ART_NONE,
                                 text=fitz.PDF_REDACT_TEXT_REMOVE):
        raise ValueError('PDF text removal failed')


def _counter(page):
    return Counter(_key(c['c'], c['origin']) for b in page.get_text('rawdict', flags=RAW_FLAGS)['blocks']
                   for line in b.get('lines', []) for s in line['spans'] for c in s['chars'] if not c['c'].isspace())


def _expected(before, replacements):
    removed = Counter(_key(g.c, g.origin) for item in replacements for g in item.unit.glyphs())
    return before - removed


def _prove(source_page, before, replacements):
    with _copy_page(source_page) as work:
        page = work[0]
        _erase(page, replacements)
        return _counter(page) == _expected(before, replacements)


def _matching_masks(before, after):
    if not before or len(before) != len(after):
        return False
    for (rect_a, blob_a), (rect_b, blob_b) in zip(before, after):
        if rect_a != rect_b:
            return False
        with Image.open(io.BytesIO(blob_a)) as a, Image.open(io.BytesIO(blob_b)) as b:
            x, y = a.getchannel('A'), b.getchannel('A')
            shared = ImageChops.darker(x,y).histogram()[255]
            total = ImageChops.lighter(x,y).histogram()[255]
            if not total or shared < .9 * total:
                return False
    return True


def _source_ink_departed(original, clean, unit):
    color = tuple((unit.first.color >> n) & 255 for n in (16,8,0))
    original_count, remaining_count = 0, 0
    for rect, glyphs in zip(unit.rects, unit.lines):
        scale = min(2, math.sqrt(MAX_PATCH_PIXELS / max(1, rect.get_area())))
        options = dict(matrix=fitz.Matrix(scale,scale), clip=rect, alpha=False, annots=False)
        masks = []
        for page in (original, clean):
            pix = page.get_pixmap(**options)
            rgb = Image.frombytes('RGB', (pix.width,pix.height), pix.samples)
            r,g,b = ImageChops.difference(rgb, Image.new('RGB',rgb.size,color)).split()
            distance = ImageChops.lighter(r, ImageChops.lighter(g,b))
            masks.append(distance.point(lambda value: 255 if value <= 32 else 0))
        allowed = Image.new('L', masks[0].size)
        draw = ImageDraw.Draw(allowed)
        for glyph in glyphs:
            if not glyph.c.isspace():
                box = glyph.rect
                draw.rectangle((math.floor(box.x0*scale)-pix.x, math.floor(box.y0*scale)-pix.y,
                                math.ceil(box.x1*scale)-pix.x-1, math.ceil(box.y1*scale)-pix.y-1), fill=255)
        before = ImageChops.darker(allowed, masks[0])
        original_count += before.histogram()[255]
        remaining_count += ImageChops.darker(before, masks[1]).histogram()[255]
    # Minor edge darkening is not evidence that the visible glyphs came off a scan.
    return original_count >= 3 and remaining_count < original_count * .65


def _check_image_backings(original, local, replacements, grid):
    # Some PDFs paint *visible* native text directly over identical text in a
    # scanned bitmap. Removing its native glyphs changes edge antialiasing but
    # leaves a readable copy. Compare both ink silhouettes on the actual backing.
    images = [fitz.Rect(b) for name,b in local.get_bboxlog() if name == 'fill-image']
    possible = [item for item in replacements if item.unit.first.kind == 'native'
                and any(image.contains(item.box) for image in images)]
    if not possible:
        return []
    rejected = []
    with _copy_page(original) as proof:
        clean = proof[0]
        _erase(clean, replacements)
        for item in possible:
            remaining = _scan_patch(clean, item.unit, grid)
            if remaining and _matching_masks(_scan_patch(local, item.unit, grid), remaining):
                item.patches = remaining
                continue
            if not _source_ink_departed(local, clean, item.unit):
                rejected.append(item.unit.id)
    return rejected


def _optional_page(page):
    # MuPDF applies text redaction in hidden optional-content groups as well. Preserve
    # pages referring to such groups even when the default rendering hides their text.
    doc = page.parent
    if not doc.get_ocgs():
        return False
    refs = [page.xref] + [v[0] for v in page.get_xobjects()] + [v[0] for v in page.get_images()]
    for ref in refs:
        if (doc.xref_get_key(ref, 'Resources/Properties')[0] != 'null'
                or doc.xref_get_key(ref, 'OC')[0] != 'null'):
            return True
    # Page resources can be inherited from a pages-tree node.
    kind, value = doc.xref_get_key(page.xref, 'Parent')
    visited = set()
    while kind == 'xref' and len(visited) < 64:
        ref = int(value.split()[0])
        if ref in visited:
            return True
        visited.add(ref)
        if doc.xref_get_key(ref, 'Resources/Properties')[0] != 'null':
            return True
        kind, value = doc.xref_get_key(ref, 'Parent')
    return False


def _apply(page, replacements, expected, shared):
    doc, xref, rotation = page.parent, page.xref, page.rotation
    old_annots = doc.xref_get_key(xref, 'Annots')
    if rotation:
        page.set_rotation(0)
    if old_annots[0] != 'null':
        # Preserve the exact link actions, widgets and unapplied source redactions.
        doc.xref_set_key(xref, 'Annots', '[]')
        page = doc.reload_page(page)
    _erase(page, replacements)
    if _counter(page) != expected:
        raise ValueError('Source page contents differed from the checked translation copy')
    if shared is not None:
        for item in replacements:
            for patch_box, png in item.patches:
                page.insert_image(patch_box, stream=png, keep_proportion=False)
        shared.add_page(page, replacements)
    else:
        _legacy_overlay(page, replacements)
    if old_annots[0] != 'null':
        doc.xref_set_key(xref, 'Annots', old_annots[1])
    if rotation:
        page.set_rotation(rotation)


def _legacy_overlay(page, replacements):
    with fitz.open() as overlay:
        layer = overlay.new_page(width=page.rect.width, height=page.rect.height)
        for item in replacements:
            for patch_box, png in item.patches:
                layer.insert_image(patch_box, stream=png, keep_proportion=False)
        for item in replacements:
            with fitz.open('pdf', item.pdf) as fragment:
                layer.show_pdf_page(item.box, fragment)
        page.show_pdf_page(page.rect, overlay)


def _page_result(page, source_language, target_language, targets, layout_version, shared):
    page_index = page.number
    report = {'pageIndex':page_index, 'eligible':0, 'translated':0, 'kept':0, 'skipped':[]}
    def skip(key, reason):
        report['skipped'].append({'id':key, 'reason':reason})
    with _content_page(page) as local:
        units, glyphs, reason = _analyse(local, source_language, page_index, layout_version)
        report['eligible'] = len(units)
        if reason:
            report['reason'] = reason
        if reason == 'no-text-layer':
            paints = {entry[0] for entry in local.get_bboxlog()}
            report['imageOnly'] = paints == {'fill-image'}
        known = {u.id for u in units}
        for key in targets:
            if key not in known:
                skip(key, 'unknown-segment')
        proposals = []
        grid = _Grid(glyphs) if targets and units else None
        has_layers = bool(grid and _optional_page(page))
        for unit in units:
            target = targets.get(unit.id)
            if unit.id not in targets or isinstance(target, str) and _text_key(target) == _text_key(unit.text):
                report['kept'] += 1
                continue
            if unit.protected_tokens and (not isinstance(target,str) or not preserves_literals(target,unit.protected_tokens)):
                skip(unit.id, 'missing-protected-literal')
                continue
            if has_layers:
                skip(unit.id, 'optional-content')
                continue
            item, failure = _prepare(local, unit, target, target_language, grid, shared is not None)
            if failure:
                skip(unit.id, failure)
            else:
                proposals.append(item)
        if proposals:
            before = _counter(local)
            if not _prove(page, before, proposals):
                # Refine an unusual failed batch, while keeping native work bounded.
                safe = []
                if layout_version >= 3:
                    groups = [proposals]
                    attempts = 0
                    while groups:
                        group = groups.pop()
                        if group is not proposals and attempts < MAX_PROOF_RETRIES:
                            attempts += 1
                            if _prove(page,before,group):
                                safe.extend(group)
                                continue
                        if len(group) > 1 and attempts < MAX_PROOF_RETRIES:
                            mid = len(group)//2
                            groups.extend((group[mid:],group[:mid]))
                        else:
                            for item in group:
                                skip(item.unit.id,'protected-text-overlap')
                else:
                    for index, item in enumerate(proposals):
                        if index < MAX_PROOF_RETRIES and _prove(page, before, [item]):
                            safe.append(item)
                        else:
                            skip(item.unit.id, 'protected-text-overlap')
                if len(safe) > 1 and not _prove(page, before, safe):
                    for item in safe:
                        skip(item.unit.id, 'protected-text-overlap')
                    safe = []
                proposals = safe
            if proposals:
                rejected = set(_check_image_backings(page, local, proposals, grid))
                for item in proposals:
                    if item.unit.id in rejected:
                        skip(item.unit.id, 'unsafe-ocr-background')
                proposals = [item for item in proposals if item.unit.id not in rejected]
            if proposals:
                _apply(page, proposals, _expected(before, proposals), shared)
                report['translated'] = len(proposals)
    if report['translated']:
        report['status'] = 'partial' if report['skipped'] else 'translated'
    elif report['skipped'] or report.get('reason'):
        report['status'] = 'skipped'
    else:
        report['status'] = 'kept'
    if layout_version >= 3:
        report['supplementSegments'] = sum(item['reason'] in {
            'unsupported-text-geometry','protected-text-overlap','target-text-unrenderable',
            'unsafe-ocr-background','optional-content'} for item in report['skipped'])
    return report


def _file_id(path):
    st = path.stat()
    return st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns


def build_pdf(source_path, output_path, source_language, target_language, get_translations, on_page=None, *,
              write_unchanged=True, layout_version=3):
    """Create the designated output atomically; the source is never a save destination.

    get_translations(index) provides a mapping from segment ID to plain target text.
    Omitted segments remain in place. Callback indices and pageIndex in reports are zero-based.
    An unpublished empty job can set write_unchanged=False to receive only its coverage report.
    """
    source, output = Path(source_path).resolve(), Path(output_path).resolve()
    if source == output or output.exists() and os.path.samefile(str(source), str(output)):
        raise ValueError('The translated PDF must have its own output path')
    if output.exists():
        raise FileExistsError(str(output))
    identity = _file_id(source)
    name = None
    pages, reasons = [], Counter()
    try:
        with fitz.open(str(source)) as doc, TranslationLayer() as layer:
            if not doc.is_pdf or doc.needs_pass:
                raise ValueError('An unlocked PDF is required')
            for index in range(len(doc)):
                targets = get_translations(index)
                if not isinstance(targets, dict):
                    raise ValueError('Translation page must be an ID-to-text mapping')
                info = _page_result(doc[index], source_language, target_language, targets, layout_version,
                                    layer if layout_version >= 2 else None)
                pages.append(info)
                reasons.update(item['reason'] for item in info['skipped'])
                if info.get('reason'):
                    reasons[info['reason']] += 1
                if on_page is not None:
                    on_page(index)
            changed = sum(v['translated'] for v in pages)
            supplements = sum(v.get('supplementSegments',0) for v in pages)
            if changed or write_unchanged or supplements:
                fd, name = tempfile.mkstemp(prefix='.translation-', suffix='.pdf', dir=str(output.parent))
                os.close(fd)
                if changed:
                    layer.attach(doc)
                    doc.save(name, garbage=2, deflate=True, use_objstms=1, encryption=fitz.PDF_ENCRYPT_KEEP)
                else:
                    shutil.copyfile(str(source), name)
        if name is not None:
            with fitz.open(name) as checked:
                if len(checked) != len(pages):
                    raise ValueError('Translated PDF page count changed')
        if _file_id(source) != identity:
            raise ValueError('Source PDF changed while building its translation')
        # Publication into the user's final location is owned by the job service. It
        # supplies a new private output path. Never overwrite a file that won the race.
        if name is not None:
            if os.name == 'nt':
                os.rename(name, str(output))
            else:
                os.link(name, str(output))
        changed_pages = sum(bool(v['translated']) for v in pages)
        return {'layoutVersion':layout_version, 'sharedTextLayer': bool(changed and layout_version >= 2),
                'pageCount':len(pages), 'pages':pages, 'eligibleSegments':sum(v['eligible'] for v in pages),
                'translatedSegments':changed, 'supplementSegments':supplements, 'keptSegments':sum(v['kept'] for v in pages),
                'skippedSegments':sum(len(v['skipped']) for v in pages),
                'translatedPages':changed_pages, 'unchangedPages':len(pages)-changed_pages,
                'noTextPages':sum(v.get('reason') == 'no-text-layer' for v in pages),
                'imageOnlyPages':sum(bool(v.get('imageOnly')) for v in pages),
                'skippedPages':sum(v['status'] == 'skipped' for v in pages), 'reasons':dict(reasons)}
    finally:
        if name is not None:
            try:
                os.unlink(name)
            except FileNotFoundError:
                pass
