"""Install the pinned optional OCR pack without trusting executable paths from HTTP clients."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import threading
import zipfile

from pdf_backend import ApiError, digest_file


class OcrComponent:
    def __init__(self, directory=None, pin=None):
        frozen = getattr(sys, "frozen", False)
        resources = Path(sys._MEIPASS) if frozen else Path(__file__).resolve().parent
        self.pin = pin or (resources / "packaging/ocr-component.sha256").read_text(encoding="ascii").strip()
        self.root = Path(directory or os.environ.get("PDF_NOTER_OCR_DIR") or
                         ((Path(sys.executable).parent if frozen else resources) / "ocr"))
        self.directory = self.root / self.pin[:16]
        self.script = resources / "ocr_engine/worker.py"
        self.lock = threading.Lock()
        self.checked = False

    def _manifest(self, raw):
        if hashlib.sha256(raw).hexdigest() != self.pin:
            raise ApiError("组件与此版 PDF Noter 不匹配，请选择配套的 OCR ZIP。", 409)
        return json.loads(raw)["files"]

    def available(self):
        return (self.directory / "component.json").is_file()

    def verify(self):
        with self.lock:
            if self.checked:
                return self.directory
            if not self.available():
                raise ApiError("请先安装离线 OCR 组件。", 409)
            files = self._manifest((self.directory/"component.json").read_bytes())
            actual={p.relative_to(self.directory).as_posix() for p in self.directory.rglob("*") if p.is_file()}
            if actual!=set(files)|{"component.json"}:
                raise ApiError("OCR 组件文件不完整或包含多余文件，请重新安装。",409)
            for name, expected in files.items():
                if digest_file(self.directory/name) != expected:
                    raise ApiError("OCR 组件校验失败，请重新安装。", 409)
            self.checked = True
            return self.directory

    def install(self, filename):
        with self.lock:
            self.root.mkdir(parents=True, exist_ok=True)
            with zipfile.ZipFile(filename) as archive, tempfile.TemporaryDirectory(dir=self.root) as temp:
                info = archive.getinfo("component.json")
                if info.file_size > 4*1024*1024:
                    raise ApiError("无效的 OCR 组件清单。")
                raw = archive.read(info)
                files = self._manifest(raw)
                names = archive.namelist()
                if len(names) != len(files)+1 or set(names) != set(files) | {"component.json"}:
                    raise ApiError("OCR 组件文件列表不匹配。")
                if sum(item.file_size for item in archive.infolist()) > 2*1024**3:
                    raise ApiError("OCR 组件超过大小限制。")
                stage = Path(temp)/"component"
                stage.mkdir()
                for name, expected in files.items():
                    path = stage/name  # Names come exclusively from the pinned manifest.
                    path.parent.mkdir(parents=True, exist_ok=True)
                    with archive.open(name) as src, path.open("xb") as dst:
                        shutil.copyfileobj(src, dst, 1024*1024)
                    if digest_file(path) != expected:
                        raise ApiError("OCR 组件文件损坏：" + name)
                (stage/"component.json").write_bytes(raw)
                previous = Path(temp)/"previous"
                if self.directory.exists():
                    self.directory.rename(previous)
                try:
                    stage.rename(self.directory)
                except OSError:
                    if previous.exists():
                        previous.rename(self.directory)
                    raise
                self.checked = True
        return {"installed":True, "version":"1.0.0"}
