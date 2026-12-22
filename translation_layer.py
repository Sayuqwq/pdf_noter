"""Compose approved translation runs on a shared vector layer, in page coordinates."""
from contextlib import contextmanager
import hashlib
import io

import fitz


@contextmanager
def recording(rect):
    listing = fitz.mupdf.fz_new_display_list(fitz.JM_rect_from_py(rect))
    device = fitz.mupdf.fz_new_list_device(listing)
    try:
        yield fitz.DisplayList(listing), fitz.DeviceWrapper(device)
    finally:
        fitz.mupdf.fz_close_device(device)


def replay(listing, device, matrix):
    fitz.mupdf.fz_run_display_list(listing.this, device.this, fitz.JM_matrix_from_py(matrix),
                                   fitz.JM_rect_from_py(fitz.INFINITE_RECT()), fitz.mupdf.FzCookie())


def placement(source, target, rotation=0):
    # show_pdf_page fits proportionally about the two centres. MuPDF page
    # coordinates have their Y axis pointing down.
    turn = fitz.Matrix(-rotation)
    rotated = source * turn
    scale = min(target.width / rotated.width, target.height / rotated.height)
    centre = (source.tl + source.br) / 2
    dest = (target.tl + target.br) / 2
    return (fitz.Matrix(1, 0, 0, 1, -centre.x, -centre.y) * turn * fitz.Matrix(scale, scale)
            * fitz.Matrix(1, 0, 0, 1, dest.x, dest.y))


def fit_recording(listing, source, target, bounds, rotation=0):
    with recording(bounds) as (result, device):
        path = fitz.mupdf.fz_new_path()
        fitz.mupdf.fz_rectto(path, *target)
        fitz.mupdf.fz_clip_path(device.this, path, 0, fitz.JM_matrix_from_py(fitz.Identity),
                                fitz.JM_rect_from_py(fitz.INFINITE_RECT()))
        replay(listing, device, placement(source, target, rotation))
        fitz.mupdf.fz_pop_clip(device.this)
    return result


def styled_run(markup, css, rect, frame, bounds, force_wrap, text_key, expected):
    story = fitz.Story(html=markup, user_css="body {margin:1px;}" + css)
    fit = story.fit_scale(fitz.Rect(0, 0, rect.width, rect.height), scale_min=1, scale_max=None)
    if not fit.big_enough:
        return None
    story.reset()
    if story.place(fit.rect)[0]:
        return None
    with recording(frame) as (listing, device):
        story.draw(device, placement(fit.rect, rect))
    text = fitz.TextPage(listing.get_textpage())
    if text_key(text.extractText()) != expected:
        return None
    ink = fitz.Rect()
    for block in text.extractRAWDICT()['blocks']:
        for line in block.get('lines', []):
            for span in line['spans']:
                for char in span['chars']:
                    if not char['c'].isspace():
                        ink |= fitz.Rect(char['bbox'])
    if ink.is_empty:
        return None
    clip = ink + (-.03, -.03, .03, .03)
    clip = (clip if force_wrap else rect | clip) & frame
    if clip.is_empty:
        return None
    scale = min(bounds.width / clip.width, bounds.height / clip.height)
    target = fitz.Rect(0, 0, clip.width * scale, clip.height * scale)
    result = fit_recording(listing, clip, target, bounds)
    if text_key(fitz.TextPage(result.get_textpage()).extractText()) == expected:
        return result
    return None


def layer_signature(page):
    scale = min(1.5, 1400 / max(page.rect.width, page.rect.height))
    pix = page.get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=True, annots=False)
    return hashlib.sha256(pix.samples_mv).digest(), hashlib.sha256(page.get_text().encode()).digest()


def subset_verified(layer):
    # This document contains generated text only. Some MuPDF font subsets
    # change punctuation outlines. Keep the original shared faces on failure.
    original = layer.tobytes(garbage=2, deflate=True, use_objstms=1)
    before = [layer_signature(page) for page in layer]
    layer.subset_fonts()
    candidate = layer.tobytes(garbage=2, deflate=True, use_objstms=1)
    if len(candidate) < len(original):
        with fitz.open(stream=candidate, filetype='pdf') as checked:
            if all(layer_signature(page) == sig for page,sig in zip(checked,before)):
                return candidate
    return original


class TranslationLayer:
    def __init__(self):
        self.buffer = io.BytesIO()
        self.writer = None
        self.indices = []

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close_writer()
        self.buffer.close()

    def close_writer(self):
        if self.writer:
            self.writer.close()
            self.writer = None

    def add_page(self, page, replacements):
        if self.writer is None:
            self.writer = fitz.DocumentWriter(self.buffer)
        device = self.writer.begin_page(page.rect)
        for item in replacements:
            replay(item.pdf, device, fitz.Matrix(1, 0, 0, 1, item.box.x0, item.box.y0))
        self.writer.end_page()
        self.indices.append(page.number)

    def attach(self, book):
        if not self.indices:
            return
        self.close_writer()
        with fitz.open(stream=self.buffer.getvalue(), filetype='pdf') as layer:
            raw = subset_verified(layer)
        with fitz.open(stream=raw, filetype='pdf') as layer:
            self._attach_pages(book, layer)

    def _attach_pages(self, book, layer):
        for number, index in enumerate(self.indices):
            page = book[index]
            rotation = page.rotation
            try:
                if rotation:
                    page.set_rotation(0)
                page.show_pdf_page(page.rect, layer, number)
            finally:
                if rotation:
                    page.set_rotation(rotation)
