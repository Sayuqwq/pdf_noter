"""Build the optional relocatable Windows x64 OCR runtime from the verified OCR environment."""
import argparse
import hashlib
import importlib.metadata
import json
from pathlib import Path
import shutil
import sys
import zipfile

ROOT = Path(__file__).resolve().parents[1]
MODELS = {
    "ch_PP-OCRv5_det_server.onnx": "0f8846b1d4bba223a2a2f9d9b44022fbc22cc019051a602b41a7fda9667e4cad",
    "ch_PP-OCRv5_rec_server.onnx": "e09385400eaaaef34ceff54aeb7c4f0f1fe014c27fa8b9905d4709b65746562a",
    "en_PP-OCRv5_rec_mobile.onnx": "c3461add59bb4323ecba96a492ab75e06dda42467c9e3d0c18db5d1d21924be8",
    "ch_ppocr_mobile_v2.0_cls_mobile.onnx": "e47acedf663230f8863ff1ab0e64dd2d82b838fceb5957146dab185a89d6215c",
}

def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--models", type=Path, nargs="+", required=True)
    args = parser.parse_args()
    if sys.version_info[:3] != (3, 12, 14) or sys.platform != "win32":
        raise SystemExit("Run with the Windows x64 OCR environment (CPython 3.12.14).")
    base = Path(sys.base_prefix)
    site = Path(sys.prefix) / "Lib/site-packages"
    files = {}
    def collect(path, name):
        if not path.is_file():
            raise FileNotFoundError(path)
        files[name] = path
    for name in ("python.exe", "python312.dll", "python3.dll", "vcruntime140.dll", "vcruntime140_1.dll", "LICENSE.txt"):
        collect(base / name, name)
    for folder in ("DLLs", "Lib"):
        for path in (base / folder).rglob("*"):
            rel = path.relative_to(base)
            if path.is_file() and not set(rel.parts) & {"site-packages", "__pycache__", "test", "tests", "idlelib", "ensurepip"}:
                collect(path, rel.as_posix())
    dependencies = {}
    for dist in importlib.metadata.distributions(path=[str(site)]):
        dependencies[dist.metadata["Name"]] = dist.version
        for record in dist.files or ():
            name = record.as_posix()
            if ".." in record.parts or {"__pycache__", "tests", "test"} & set(record.parts):
                continue
            if record.suffix in (".pyc", ".onnx") or record.name in {"direct_url.json", "uv_cache.json", "RECORD", "INSTALLER"}:
                continue
            path = site / record
            if path.is_file():
                collect(path, "Lib/site-packages/" + name)
    for name, expected in MODELS.items():
        path = next((p/name for p in args.models if (p/name).is_file() and digest(p/name)==expected), None)
        if not path:
            raise SystemExit("Missing pinned model: " + name)
        collect(path, "models/" + name)
    for name, version in {"rapidocr":"3.10.0", "onnxruntime-directml":"1.24.4", "ocrmypdf":"17.13.0"}.items():
        if dependencies.get(name) != version:
            raise SystemExit("Unexpected version: " + name)
    manifest = {"format":1, "version":"1.0.0", "python":"3.12.14", "dependencies":dependencies,
                "files":{key:digest(path) for key,path in sorted(files.items())}}
    raw = json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()
    target = ROOT / "releases/PDFNoter-OCR-1.0.0-win-x64.zip"
    target.parent.mkdir(exist_ok=True)
    stage = target.with_suffix(".building")
    with zipfile.ZipFile(stage, "w", zipfile.ZIP_DEFLATED, compresslevel=4) as archive:
        archive.writestr("component.json", raw)
        for name, path in sorted(files.items()):
            archive.write(path, name)
    stage.replace(target)
    (ROOT / "packaging/ocr-component.sha256").write_text(hashlib.sha256(raw).hexdigest()+"\n", encoding="ascii")
    print(target, target.stat().st_size, digest(target), flush=True)

if __name__ == "__main__":
    main()
