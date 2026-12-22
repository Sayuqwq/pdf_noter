"""Case and Unicode word matching against original PDF character geometry."""

import ctypes
import ctypes.util
import os
import re
import unicodedata
from functools import lru_cache


@lru_cache(maxsize=1)
def _word_api():
    if os.name == 'nt':
        system = os.path.join(os.environ['SystemRoot'],'System32')
        names = [os.path.join(system, dll) for dll in ('icu.dll','icuin.dll','icuuc.dll')]
    else:
        names = [ctypes.util.find_library(module) for module in ('icuuc','icui18n')]
    for name in names:
        if not name:
            continue
        try:
            lib = ctypes.CDLL(name)
        except OSError:
            continue
        for suffix in ('', *('_' + v for v in re.findall(r'\d+', name))):
            try:
                init, first, advance, close = [getattr(lib, 'ubrk_' + fn + suffix)
                                               for fn in ('open', 'first', 'next', 'close')]
            except AttributeError:
                continue
            init.argtypes = [ctypes.c_int32, ctypes.c_char_p, ctypes.c_void_p, ctypes.c_int32,
                             ctypes.POINTER(ctypes.c_int32)]
            init.restype = ctypes.c_void_p
            for func in (first, advance, close):
                func.argtypes = [ctypes.c_void_p]
            close.restype = None
            return init, first, advance, close
    return None


def word_boundaries(text):
    api = _word_api()
    if not api:
        if re.search(r'[\u3040-\u30ff\u3400-\u9fff]', text):
            raise ValueError('此系统缺少中日文全词搜索所需的 ICU 分词组件。')
        groups = [c.isalnum() or c == '_' or unicodedata.category(c).startswith('M') for c in text]
        return {0,len(text)} | {i for i in range(1,len(text)) if not groups[i-1] or not groups[i]}
    init, first, advance, close = api
    raw = text.encode('utf-16-le')
    buffer = ctypes.create_string_buffer(raw)
    error = ctypes.c_int32()
    locale = b'ja' if re.search(r'[\u3040-\u30ff]',text) else b'root'
    iterator = init(1, locale, buffer, len(raw)//2, ctypes.byref(error))
    if not iterator or error.value > 0:
        if iterator:
            close(iterator)
        raise ValueError('无法初始化全词搜索。')
    try:
        positions, pos = set(), first(iterator)
        while pos >= 0:
            positions.add(pos)
            pos = advance(iterator)
        if len(raw) == len(text)*2:
            return positions
        offset = 0
        result = {0}
        for i, c in enumerate(text,1):
            offset += 2 if ord(c) > 0xffff else 1
            if offset in positions:
                result.add(i)
        return result
    finally:
        close(iterator)


def _line_text(lines):
    chars, geometry = [], []
    for line_no, line in enumerate(lines):
        glyphs = [c for span in line['spans'] for c in span['chars']]
        if not glyphs:
            continue
        if chars and chars[-1] in ('-', '\u00ad') and glyphs[0]['c'].isalpha():
            chars.pop()
            geometry.pop()
        elif chars:
            # A wrap can separate words in a phrase but isn't a printed space.
            chars.append('\n')
            geometry.append(None)
        for glyph in glyphs:
            for c in glyph['c']:
                chars.append(' ' if c.isspace() else c)
                geometry.append((line_no,glyph['bbox']))
    return ''.join(chars), geometry


def _match_boxes(text, chars, first, last, leading, trailing, lines, fitz):
    boxes = []
    previous_line, previous = None, None
    for i in range(first, last):
        if chars[i] is None or (text[i] == ' ' and first + leading <= i < last - trailing):
            continue
        line, box = chars[i]
        same_run = False
        if line == previous_line:
            dx, dy = lines[line].get('dir', (1, 0))
            axis = 0 if abs(dx) >= abs(dy) else 1
            cross = 1 - axis
            gap = max(box[axis] - previous[axis+2], previous[axis] - box[axis+2])
            height = max(box[cross+2] - box[cross], previous[cross+2] - previous[cross])
            same_run = gap <= 4 * height
        if same_run:
            boxes[-1] |= fitz.Rect(box)
        else:
            boxes.append(fitz.Rect(box))
        previous_line, previous = line, box
    return boxes


def search_page(page, query, case_sensitive, whole_word, fitz, *, across_blocks=False):
    if not query:
        return []
    needle = query if case_sensitive else query.casefold()
    words = needle.split()
    leading = len(needle) - len(needle.lstrip())
    trailing = len(needle) - len(needle.rstrip())
    expression = (' ' * leading + r'\s+'.join(map(re.escape, words)) + ' ' * trailing
                  if words else ' ' * len(needle))
    pattern = re.compile(expression)
    flags = fitz.TEXTFLAGS_SEARCH & ~fitz.TEXT_DEHYPHENATE & ~fitz.TEXT_PRESERVE_IMAGES
    result = []
    textpage = page.get_textpage(flags=flags)
    # Reject obvious misses before allocating glyph dictionaries. Ignore all
    # whitespace and possible line-end hyphens here; only the glyph matcher
    # below may declare a hit and assign its physical rectangles.
    def compact(text):
        return ''.join(text.split()).replace('-', '').replace('\u00ad', '')
    plain = textpage.extractText()
    if compact(needle) not in compact(plain if case_sensitive else plain.casefold()):
        return []
    groups = [block['lines'] for block in textpage.extractRAWDICT()['blocks'] if 'lines' in block]
    bounds, rotation = page.rect, page.rotation_matrix
    if across_blocks:
        # A printed sentence can wrap into another PDF block. Keep a distinct
        # line identity for each physical line, even when their coordinates coincide.
        groups = [[line for lines in groups for line in lines]]
    for lines in groups:
        text, chars = _line_text(lines)
        folded = text if case_sensitive else text.casefold()
        match = pattern.search(folded)
        if not match:
            continue
        boundaries = word_boundaries(text) if whole_word and words else None
        offsets = None
        if len(folded) != len(text):
            offsets, offset = {0:0}, 0
            for i,c in enumerate(text,1):
                offset += len(c.casefold())
                offsets[offset] = i
        while match:
            at, stop = match.span()
            first,last = (offsets.get(at),offsets.get(stop)) if offsets else (at,stop)
            if first is None or last is None or (boundaries is not None and
                    (first + leading not in boundaries or last - trailing not in boundaries)):
                match = pattern.search(folded, at+1)
                continue
            rects = []
            for box in _match_boxes(text, chars, first, last, leading, trailing, lines, fitz):
                rect = (box * rotation) & bounds
                if not rect.is_empty:
                    rects.append([rect.x0/bounds.width,rect.y0/bounds.height,rect.width/bounds.width,rect.height/bounds.height])
            if rects:
                snippet = text[max(0,first-52):last+76][:200].replace('\n', ' ')
                result.append({'pageIndex':page.number,'rects':rects,'text':snippet})
                if len(result) > 5000:
                    return result
            match = pattern.search(folded, stop)
    return result
