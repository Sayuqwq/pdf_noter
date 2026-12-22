"""Source-preserving hidden text composition, adapted from the Minna and DK finalizers."""
from collections import Counter, defaultdict
import hashlib
import unicodedata

from lxml import etree
import ocrmypdf
import ocrmypdf.fpdf_renderer.renderer as renderer
from ocrmypdf.font import MultiFontManager
from ocrmypdf.fpdf_renderer import Fpdf2MultiPageRenderer
from ocrmypdf.hocrtransform.hocr_parser import HocrParser
from pathlib import Path
import pikepdf
import pypdfium2 as pdfium


def normalize(text):
    return "".join(unicodedata.normalize("NFKC",text).split())


def pdf_text(page):
    tp = page.get_textpage()
    try:
        return tp.get_text_range()
    finally:
        tp.close()


def pure_text_form(form, seen=()):
    if form is None or form.get("/Subtype") != pikepdf.Name.Form or len(seen)>8 or form.objgen in seen:
        return False
    mode = None
    modes = []
    shown = False
    safe = {"BT","ET","Tf","Tm","Td","TD","Tc","Tw","Tz","TL","Ts","T*","cm","g","rg","G","RG","w","J","j","M","d","BMC","BDC","EMC"}
    for args, op in pikepdf.parse_content_stream(form):
        name = str(op)
        if name == "Tr":
            mode = int(args[0])
        elif name == "q":
            modes.append(mode)
        elif name == "Q" and modes:
            mode = modes.pop()
        elif name in {"Tj","TJ","'",'"'}:
            if mode != 3:
                return False
            shown = True
        elif name == "Do":
            child = form.get("/Resources",{}).get("/XObject",{}).get(str(args[0]))
            if not pure_text_form(child, seen+(form.objgen,)):
                return False
            shown = True
        elif name not in safe:
            return False
    return shown and not modes


def strip_ocr(pdf, page):
    """Remove only isolated invisible text draws. Do not mutate shared forms or resources."""
    changed = False
    original = page.get("/Contents")
    streams = list(original) if isinstance(original,pikepdf.Array) else [original] if original else []
    result = []
    for stream in streams:
        operations = list(pikepdf.parse_content_stream(stream))
        keep = []
        hidden_draws = set()
        block = None
        mode = None
        for i, ins in enumerate(operations):
            if not isinstance(ins,pikepdf.ContentStreamInstruction):
                block = None
                continue
            args,op = ins
            name = str(op)
            if name=="BT":
                block, mode = [], None
            elif block is not None and name=="Tr":
                mode=int(args[0])
            elif block is not None and name in ("Tj","TJ","'",'"'):
                if mode==3 and name in ("Tj","TJ"):
                    block.append(i)
                else:
                    block=None
            elif name=="ET" and block is not None:
                hidden_draws.update(block)
                block=None
            elif name=="Do":
                form = page.resources.get("/XObject",{}).get(str(args[0]))
                if pure_text_form(form):
                    hidden_draws.add(i)
        if hidden_draws:
            keep = [ins for i,ins in enumerate(operations) if i not in hidden_draws]
            result.append(pdf.make_stream(pikepdf.unparse_content_stream(keep)))
            changed = True
        else:
            result.append(stream)
    if changed:
        page.obj["/Contents"]=pikepdf.Array(result)
    return changed


def line_boxes(rows):
    """Separate overlapping recognition boxes for the same text in one column.

    PDFium can suppress a whole repeated text object if its glyph bounds reach
    into the adjacent copy. Split just the shared vertical margin. Keep the
    recognition checkpoint and the horizontal extent of each line intact.
    """
    boxes = [list(box) for _, box, _ in rows]
    repeats = defaultdict(list)
    for i, (text, _, _) in enumerate(rows):
        repeats[normalize(text)].append(i)
    for indices in repeats.values():
        indices.sort(key=lambda i: rows[i][1][1])
        for n, i in enumerate(indices):
            x0, y0, x1, y1 = rows[i][1]
            for m in range(n + 1, len(indices)):
                j = indices[m]
                left, top, right, bottom = rows[j][1]
                if top >= y1:
                    break
                overlap = min(x1, right) - max(x0, left)
                if overlap <= min(x1 - x0, right - left) / 2:
                    continue
                seam = (top + min(y1, bottom)) // 2
                if (y0 + y1) / 2 < seam < (top + bottom) / 2:
                    boxes[i][3] = min(boxes[i][3], seam)
                    boxes[j][1] = max(boxes[j][1], seam)
    return boxes


def line_tree(record, path):
    dpi=record["dpi"]
    root=etree.Element("html", nsmap={None:"http://www.w3.org/1999/xhtml"})
    body=etree.SubElement(root,"body")
    pg=etree.SubElement(body,"div",{"class":"ocr_page","title":f"bbox 0 0 {record['width']} {record['height']}; scan_res {round(dpi)} {round(dpi)}"})
    par=etree.SubElement(pg,"p",{"class":"ocr_par","lang":"eng" if record["profile"]=="en" else "jpn"})
    rows=record["rows"]
    for (text,_,score),box in zip(rows,line_boxes(rows)):
        x0,y0,x1,y1=box
        h=y1-y0
        bounds=f"bbox {x0} {y0} {x1} {y1}"
        line=etree.SubElement(par,"span",{"class":"ocr_line","title":f"{bounds}; baseline 0 {-0.15*h:.2f}; x_size {h}"})
        etree.SubElement(line,"span",{"class":"ocrx_word","title":f"{bounds}; x_wconf {round(score*100)}"}).text=text
    path.write_bytes(etree.tostring(root,encoding="utf-8",xml_declaration=True))
    return HocrParser(path).parse()


def attach(page, layer):
    x0,y0,x1,y1=map(float,page.cropbox)
    w,h=x1-x0,y1-y0
    lw,lh=map(float,list(layer.mediabox)[2:])
    # /Rotate is inheritable on the page tree.
    parent=page.obj
    while "/Rotate" not in parent and "/Parent" in parent:
        parent=parent.Parent
    rotation=int(parent.get("/Rotate",0))%360
    matrix={0:(w/lw,0,0,h/lh,x0,y0),90:(0,h/lw,-w/lh,0,x1,y0),
            180:(-w/lw,0,0,-h/lh,x1,y1),270:(0,-h/lw,w/lh,0,x0,y1)}[rotation]
    form=layer.as_form_xobject()
    form["/PDFNoterOCR"]=1
    name=page.add_resource(form,pikepdf.Name.XObject)
    page.contents_add(b"q\n",prepend=True)
    page.contents_add(("Q\nq "+" ".join(f"{v:.10f}" for v in matrix)+f" cm {name} Do Q\n").encode("ascii"))


def build_layers(records, scratch):
    profile=records[0][1]["profile"]
    original=renderer.Fpdf2PdfRenderer
    class ExactText(original):
        def _check_aspect_ratio_plausible(self,*args,**kwargs):
            return True
        def _encode_shaped_text(self,pdf,text,is_rtl=False,shaped=True):
            if text.endswith("- "):
                text=text[:-1]+("\u2002" if profile=="en" else "\u3000")
            return super()._encode_shaped_text(pdf,text,is_rtl,shaped)
    renderer.Fpdf2PdfRenderer=ExactText
    try:
        trees=[(i,line_tree(data,scratch/"line.hocr"),data["dpi"]) for i,data in records]
        target=scratch/"layers.pdf"
        manager=MultiFontManager(Path(ocrmypdf.__file__).parent/"data")
        Fpdf2MultiPageRenderer(pages_data=trees,multi_font_manager=manager,invisible_text=True).render(target)
        return target
    finally:
        renderer.Fpdf2PdfRenderer=original


def restore_drawing(page, original):
    for key, value in original.items():
        if value is not None:
            page.obj[key] = value
        elif key in page.obj:
            del page.obj[key]


def render_chunk(pdf, records, scratch, on_failure=None):
    """Return the original page drawings so verification can undo individual overlays."""
    if not records:
        return {}
    try:
        target = build_layers(records, scratch)
    except (OSError, MemoryError):
        raise
    except Exception as exc:
        if on_failure is None:
            raise
        if len(records) == 1:
            on_failure(records[0][0], exc)
            return {}
        middle = len(records) // 2
        return (render_chunk(pdf, records[:middle], scratch, on_failure)
                | render_chunk(pdf, records[middle:], scratch, on_failure))

    drawings = {}
    with pikepdf.open(target) as layers:
        for (index, record), layer in zip(records, layers.pages, strict=True):
            page = pdf.pages[index]
            original = {key: page.get(key) for key in ("/Contents", "/Resources")}
            try:
                # Contents arrays and resource dictionaries can be indirect and shared.
                # Detach the containers before editing, keep all original streams and IDs.
                resources = pikepdf.Dictionary(page.resources)
                if "/XObject" in resources:
                    resources.XObject = pikepdf.Dictionary(resources.XObject)
                page.obj.Resources = resources
                if isinstance(original["/Contents"], pikepdf.Array):
                    page.obj.Contents = pikepdf.Array(original["/Contents"])
                if record["replace"] and not strip_ocr(pdf, page):
                    raise ValueError("原文字层无法安全替换。")
                attach(page, layer)
            except (OSError, MemoryError):
                raise
            except Exception as exc:
                restore_drawing(page, original)
                if on_failure is None:
                    raise
                on_failure(index, exc)
            else:
                drawings[index] = original
    return drawings


def image_signatures(page):
    result=[]
    def visit(resources,seen):
        for obj in resources.get("/XObject",{}).values():
            if obj.objgen in seen:
                continue
            seen.add(obj.objgen)
            if obj.get("/Subtype")==pikepdf.Name.Image:
                result.append((int(obj.Width),int(obj.Height),str(obj.get("/Filter")),hashlib.sha256(obj.read_raw_bytes()).digest()))
                for key in ("/Mask","/SMask"):
                    mask=obj.get(key)
                    if isinstance(mask,pikepdf.Stream):
                        result.append((int(mask.Width),int(mask.Height),str(mask.get("/Filter")),hashlib.sha256(mask.read_raw_bytes()).digest()))
            elif obj.get("/Subtype")==pikepdf.Name.Form:
                visit(obj.get("/Resources",{}),seen)
    visit(page.resources,set())
    return sorted(result)


def verify_page(a,b,original,final,record):
    for name in ("mediabox","cropbox","trimbox","bleedbox","artbox"):
        if list(getattr(a,name))!=list(getattr(b,name)):
            raise ValueError("页面边界已改变。")
    if (a.get("/UserUnit",1)!=b.get("/UserUnit",1) or original.get_rotation()!=final.get_rotation()
            or image_signatures(a)!=image_signatures(b)):
        raise ValueError("页方向、图片或蒙版校验失败。")
    scale=min(1,1200/max(original.get_size()))
    def pixels(page):
        bitmap=page.render(scale=scale,draw_annots=True)
        try:
            return bitmap.to_pil().tobytes()
        finally:
            bitmap.close()
    if pixels(original)!=pixels(final):
        raise ValueError("原页与 OCR 版渲染结果不同。")
    if not record["rows"]:
        return
    text=normalize(pdf_text(final))
    counts=Counter(normalize(row[0]) for row in record["rows"])
    for line,count in counts.items():
        if line and text.count(line)<count:
            raise ValueError("无法在生成的 PDF 中提取完整的识别行：" + line[:60])
