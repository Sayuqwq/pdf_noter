"""Assemble the Linux-only CPU OCR environment from pinned wheels and models."""
import hashlib
import json
import stat
import zipfile
from pathlib import Path, PurePosixPath

from build_ocr_component import MODELS


MODEL_ARCHIVE = {
    "name": "ocr.zip",
    "url": "https://github.com/Sayuqwq/pdf_noter/releases/download/v1.1.28/ocr.zip",
    "sha256": "f60e3e4068b9d60ebad59ede95c94d02ac08872eed462b244add8a3e24eee3fc",
}


def wheel_files(file):
    with zipfile.ZipFile(file) as wheel:
        for item in wheel.infolist():
            path = PurePosixPath(item.filename)
            if item.is_dir() or {"tests", "test", "__pycache__"} & set(path.parts):
                continue
            if path.suffix in (".pyc", ".onnx") or path.name in ("RECORD", "direct_url.json"):
                continue
            if ".data/" in item.filename:
                _, suffix = item.filename.split(".data/", 1)
                library, _, rel = suffix.partition("/")
                if library not in ("platlib", "purelib"):
                    continue
                path = PurePosixPath(rel)
            if (path.is_absolute() or ".." in path.parts or "\\" in item.filename
                    or stat.S_ISLNK(item.external_attr >> 16)):
                raise ValueError("Unsafe OCR wheel entry")
            yield "site-packages/" + path.as_posix(), wheel.read(item)


def bundle_ocr(root, cache, dependency, digest, add, out):
    lock = (root / "packaging/linux/ocr-x86_64.json").read_bytes()
    wheels = [dependency(item, cache) for item in json.loads(lock)]
    archive = root / "releases/public/v1.1.28/ocr.zip"
    if not archive.is_file() or digest(archive) != MODEL_ARCHIVE["sha256"]:
        archive = dependency(MODEL_ARCHIVE, cache)

    def entries():
        yield "ocr-x86_64.json", lock
        for wheel in wheels:
            yield from wheel_files(wheel)
        with zipfile.ZipFile(archive) as models:
            for name, expected in MODELS.items():
                data = models.read("models/" + name)
                if hashlib.sha256(data).hexdigest() != expected:
                    raise ValueError("Incorrect model " + name)
                yield "models/" + name, data

    hashes = {}
    for name, data in entries():
        if name in hashes:
            raise ValueError("Duplicate OCR file: " + name)
        hashes[name] = hashlib.sha256(data).hexdigest()
    manifest = json.dumps(dict(format=1, version="1.0.0", platform="linux-x86_64", files=hashes),
                          sort_keys=True, separators=(",", ":")).encode()
    pin = hashlib.sha256(manifest).hexdigest()
    folder = "app/ocr/" + pin[:16] + "/"
    add(out, "app/packaging/ocr-component.sha256", (pin+"\n").encode())
    add(out, folder+"component.json", manifest)
    for name, data in entries():
        add(out, folder+name, data)
    return pin
