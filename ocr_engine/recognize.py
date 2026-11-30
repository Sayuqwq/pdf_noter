"""Pinned RapidOCR PP-OCRv5 profiles and bounded page rasterization."""
import ctypes as c
import os
import uuid

from PIL import Image, ImageDraw


def adapters():
    if os.name != "nt":
        return []
    class Desc(c.Structure):
        _fields_=[("name",c.c_wchar*128),("ids",c.c_uint*4),("video",c.c_size_t),("system",c.c_size_t),
                  ("shared",c.c_size_t),("luid",c.c_uint*2),("flags",c.c_uint)]
    def method(ptr,index,result,*args):
        table=c.cast(ptr,c.POINTER(c.POINTER(c.c_void_p))).contents
        return c.WINFUNCTYPE(result,c.c_void_p,*args)(table[index])
    iid=c.create_string_buffer(uuid.UUID("770aae78-f26f-4dba-a829-253c83d1b387").bytes_le)
    factory=c.c_void_p()
    if c.WinDLL("dxgi").CreateDXGIFactory1(iid,c.byref(factory)):
        return []
    devices=[]
    try:
        for index in range(16):
            ptr=c.c_void_p()
            if method(factory,12,c.c_long,c.c_uint,c.POINTER(c.c_void_p))(factory,index,c.byref(ptr)):
                break
            try:
                desc=Desc()
                if not method(ptr,10,c.c_long,c.POINTER(Desc))(ptr,c.byref(desc)) and not desc.flags&2:
                    devices.append((desc.video,index,desc.name))
            finally:
                method(ptr,2,c.c_ulong)(ptr)
    finally:
        method(factory,2,c.c_ulong)(factory)
    return sorted(devices,reverse=True)


def engine(profile, models, cpu_only=False):
    import onnxruntime as ort
    from rapidocr import RapidOCR,ModelType,OCRVersion,LangDet,LangRec
    from rapidocr.inference_engine.onnxruntime.main import OrtInferSession
    from rapidocr.inference_engine.onnxruntime.provider_config import ProviderConfig
    if not getattr(OrtInferSession,"_pdfnoter_configured",False):
        original=OrtInferSession._init_sess_opts
        def options(cfg):
            opts=original(cfg)
            opts.enable_mem_pattern=False
            opts.execution_mode=ort.ExecutionMode.ORT_SEQUENTIAL
            return opts
        OrtInferSession._init_sess_opts=staticmethod(options)
        OrtInferSession._pdfnoter_configured=True
        ProviderConfig.dml_ep_cfg=lambda self:dict(self.cfg.dml_ep_cfg)
    devices=[] if cpu_only or "DmlExecutionProvider" not in ort.get_available_providers() else adapters()
    for _,device,name in [*devices,(0,None,"CPU")]:
        params={
            "Det.model_type":ModelType.SERVER,"Det.ocr_version":OCRVersion.PPOCRV5,"Det.lang_type":LangDet.CH,
            "Rec.model_type":ModelType.MOBILE if profile=="en" else ModelType.SERVER,
            "Rec.ocr_version":OCRVersion.PPOCRV5,"Rec.lang_type":LangRec.EN if profile=="en" else LangRec.CH,
            "Global.model_root_dir":str(models),"Rec.rec_batch_num":1,"Global.max_side_len":3200,
            "Det.limit_side_len":1600,"Det.limit_type":"max",
            "Det.model_path":str(models/"ch_PP-OCRv5_det_server.onnx"),
            "Cls.model_path":str(models/"ch_ppocr_mobile_v2.0_cls_mobile.onnx"),
            "Rec.model_path":str(models/("en_PP-OCRv5_rec_mobile.onnx" if profile=="en" else "ch_PP-OCRv5_rec_server.onnx")),
            "EngineConfig.onnxruntime.intra_op_num_threads":2,"EngineConfig.onnxruntime.inter_op_num_threads":1,
            "EngineConfig.onnxruntime.use_dml":device is not None,
        }
        if device is not None:
            params["EngineConfig.onnxruntime.dml_ep_cfg"]={"device_id":device}
        try:
            instance=RapidOCR(params=params)
            expected="CPUExecutionProvider" if device is None else "DmlExecutionProvider"
            stages=(instance._load_det_model(),instance._load_rec_model(),instance._load_cls_model())
            if not all(stage.session.session.get_providers()[0]==expected for stage in stages):
                raise RuntimeError("OCR provider mismatch")
            return instance,name
        except Exception:
            if device is None:
                raise


def page_image(page, inventory, replace):
    scale=min(300/72,3200/max(page.get_size()))
    bitmap=page.render(scale=scale,draw_annots=False)
    try:
        im=bitmap.to_pil().convert("RGB")
    finally:
        bitmap.close()
    w,h=im.size
    def rect(box):
        return tuple(round(v*(w if i%2==0 else h)) for i,v in enumerate(box))
    if inventory["images"] and inventory["lines"]:
        mask=Image.new("L",im.size,0)
        draw=ImageDraw.Draw(mask)
        for r in inventory["images"]:
            draw.rectangle(rect(r),fill=255)
        im=Image.composite(im,Image.new("RGB",im.size,"white"),mask)
    draw=ImageDraw.Draw(im)
    for kind,box in inventory["lines"]:
        if kind=="ocr" and replace:
            continue
        x0,y0,x1,y1=rect(box)
        draw.rectangle((x0-1,y0-1,x1+1,y1+1),fill="white")
    return im,scale*72


def read_rows(result,w,h):
    if result.txts is None:
        return []
    rows=[]
    for text,poly,score in zip(result.txts,result.boxes,result.scores,strict=True):
        if not text.strip():
            continue
        x0,y0=poly.min(axis=0)
        x1,y1=poly.max(axis=0)
        box=[max(0,round(float(x0))),max(0,round(float(y0))),min(w,round(float(x1))),min(h,round(float(y1)))]
        if box[2]>box[0] and box[3]>box[1]:
            rows.append([text,box,float(score)])
    return rows
