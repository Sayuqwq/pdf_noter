"""Build the Linux x86-64 portable archive on Windows or Linux without running target code."""
import argparse
from contextlib import contextmanager
import gzip
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import posixpath
import re
import shutil
import stat
import tarfile
import tempfile
import urllib.request
import zipfile

from source_release import ROOT, sources, fingerprint
from release_milestones import release_identity
from linux_ocr import bundle_ocr


LINUX = ROOT / "packaging/linux"
SITE = "python/lib/python3.11/site-packages"


def digest(path):
    value = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            value.update(chunk)
    return value.hexdigest()


def dependency(item, cache):
    dest = cache / item["name"]
    if dest.is_file() and digest(dest) == item["sha256"]:
        return dest
    with tempfile.TemporaryDirectory(dir=cache) as tmp:
        part = Path(tmp) / dest.name
        with urllib.request.urlopen(item["url"], timeout=120) as src, part.open("wb") as out:
            shutil.copyfileobj(src, out)
        if digest(part) != item["sha256"]:
            raise ValueError("Checksum mismatch: " + dest.name)
        os.replace(part, dest)
    return dest


def safe(name):
    entry = PurePosixPath(name)
    if entry.is_absolute() or ".." in entry.parts or not entry.parts or "\\" in name or ":" in name:
        raise ValueError("Invalid archive path: " + name)
    return "PDFNoter/" + entry.as_posix()


def add(out, name, data, mode=0o644):
    entry = tarfile.TarInfo(safe(name))
    entry.size, entry.mode = len(data), mode
    out.addfile(entry, io.BytesIO(data))


class LinuxArchive:
    """Write a full installation and a small program layer sharing one file manifest."""
    def __init__(self, full, program):
        self.full, self.program, self.files = full, program, {}

    def addfile(self, entry, stream=None):
        name = entry.name[len("PDFNoter/"):]
        if name in self.files:
            raise ValueError("Duplicate archive entry: "+name)
        if entry.isdir():
            self.full.addfile(entry)
            return
        if entry.issym():
            self.files[name] = ["symlink",entry.linkname]
            self.full.addfile(entry)
            return
        if not entry.isfile():
            raise ValueError("Unsupported member: "+name)
        data = stream.read()
        self.files[name] = [entry.mode,hashlib.sha256(data).hexdigest()]
        self.full.addfile(entry, io.BytesIO(data))
        if not name.startswith(("electron/","python/","git/","app/ocr/")):
            self.program.addfile(entry,io.BytesIO(data))


def archive_runtime(out, file):
    if file.name.endswith(".tar.gz"):
        with tarfile.open(file, "r|gz") as src:
            for entry in src:
                original = entry.name
                if not original.startswith("python/") and original != "python":
                    raise ValueError(original)
                stream = src.extractfile(entry) if entry.isfile() else None
                if entry.issym():
                    if not posixpath.normpath(posixpath.join(posixpath.dirname(original), entry.linkname)).startswith("python/"):
                        raise ValueError(entry.linkname)
                elif entry.islnk():
                    entry.linkname = safe(entry.linkname)
                elif not entry.isfile() and not entry.isdir():
                    raise ValueError(original)
                entry.name = safe(original)
                entry.uid = entry.gid = entry.mtime = 0
                entry.uname = entry.gname = ""
                entry.mode &= 0o777
                out.addfile(entry, stream)
        return
    wheel = file.suffix == ".whl"
    with zipfile.ZipFile(file) as src:
        for entry in src.infolist():
            if entry.is_dir():
                continue
            name = entry.filename
            if wheel and ".data/" in name:
                directory, name = name.split(".data/", 1)[1].split("/", 1)
                if directory not in ("purelib", "platlib"):
                    raise ValueError("Unsupported wheel layout: " + entry.filename)
            full = (SITE if wheel else "electron") + "/" + name
            item = tarfile.TarInfo(safe(full))
            mode = entry.external_attr >> 16
            item.mode = 0o755 if mode & 0o111 else 0o644
            with src.open(entry) as stream:
                if stat.S_ISLNK(mode):
                    item.type = tarfile.SYMTYPE
                    item.linkname = stream.read().decode()
                    if not posixpath.normpath(posixpath.join(posixpath.dirname(full),item.linkname)).startswith("electron/"):
                        raise ValueError(item.linkname)
                    out.addfile(item)
                else:
                    item.size = entry.file_size
                    out.addfile(item, stream)


@contextmanager
def compressed_tar(path):
    with path.open("wb") as raw, gzip.GzipFile(filename="",fileobj=raw,mode="wb",mtime=0,compresslevel=4) as gz:
        with tarfile.open(fileobj=gz,mode="w|") as stream:
            yield stream


def build(cache, dest):
    cache.mkdir(parents=True, exist_ok=True)
    dest.mkdir(parents=True, exist_ok=True)
    version = json.loads((ROOT / "package.json").read_bytes())["version"]
    history = (ROOT/"web/version-history.js").read_text(encoding="utf-8")
    numbers = [int(n) for n in re.findall(r'\blinuxPushed:\s*(\d+)',history)]
    if numbers[::-1] != list(range(1,len(numbers)+1)):
        raise ValueError("Linux release numbers must be consecutive")
    sequence = len(numbers)
    identity = dict(version=version,platform="linux-x86_64",sequence=sequence,**release_identity(history,version))
    source_hash = fingerprint(sources(ROOT))
    target = dest / ("PDFNoter-" + version + "-linux-x86_64.tar.gz")
    inputs = [dependency(item, cache) for item in json.loads((LINUX / "runtime-x86_64.json").read_bytes())]
    with tempfile.TemporaryDirectory(dir=dest) as tmp:
        part = Path(tmp) / target.name
        patch = Path(tmp)/"linux-app.tar.gz"
        with compressed_tar(part) as full, compressed_tar(patch) as program:
            out = LinuxArchive(full,program)
            for file in inputs:
                archive_runtime(out, file)
            from bundle_sync_git import linux_files
            for name, value, mode in linux_files(ROOT / "artifacts/sync-deps"):
                if mode is None:
                    entry = tarfile.TarInfo(safe(name))
                    entry.type, entry.linkname = tarfile.SYMTYPE, value
                    out.addfile(entry)
                else:
                    add(out, name, value, mode)
            pin = bundle_ocr(ROOT,cache,dependency,digest,add,out)
            for name, data in sources(ROOT):
                if name.startswith(("web/","ocr_engine/")) or "/" not in name and name.endswith(".py") or name == "packaging/release-key.json":
                    add(out, "app/" + name, data)
                elif name == "LICENSE" or name.startswith("packaging/") and name.endswith("-LICENSE"):
                    add(out, name, data)
            for script in ["PDFNoter", "PDFNoterMCP", "PDFNoterSync"]:
                add(out, script, (LINUX/script).read_bytes().replace(b"\r\n", b"\n"), 0o755)
            add(out, "sync-background.c", (LINUX/"sync-background.c").read_bytes())
            for f in sorted((LINUX/"desktop").iterdir()):
                content = f.read_bytes()
                if f.name == "package.json":
                    content = json.dumps(dict(json.loads(content),version=version)).encode()
                add(out, "desktop/"+f.name, content)
            add(out, "app/service.py", (LINUX/"service.py").read_bytes())
            add(out, "README.md", (ROOT/"docs/LINUX.md").read_bytes())
            add(out, "SOURCE.md", (ROOT/"packaging/public/SOURCE.md").read_bytes())
            add(out, "runtime-x86_64.json", (LINUX/"runtime-x86_64.json").read_bytes())
            manifest = dict(identity,publicSequence=sequence,files=out.files,ocr=pin,
                            correspondingSourceSHA256=source_hash)
            meta = json.dumps(manifest,sort_keys=True,separators=(",",":")).encode()
            for bundle in (full,program):
                add(bundle,"release-manifest.json",meta)
        if source_hash != fingerprint(sources(ROOT)):
            raise ValueError("Source changed while building Linux package")
        os.replace(part,target)
        os.replace(patch,dest/patch.name)
        (dest/"release-manifest.json").write_bytes(meta)
    checksum = digest(target)
    target.with_suffix(target.suffix + ".sha256").write_bytes(f"{checksum}  {target.name}\n".encode("ascii"))
    manifest = json.loads((LINUX/"io.github.Sayuqwq.PDFNoter.json").read_bytes())
    manifest["modules"][0]["sources"] = [dict(type="archive",path=target.name,sha256=checksum)]
    (dest/"io.github.Sayuqwq.PDFNoter.json").write_text(json.dumps(manifest, indent=2)+"\n", encoding="utf-8")
    print(target, checksum)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, default=ROOT/"artifacts/linux-port")
    parser.add_argument("--out", type=Path, default=ROOT/"dist/linux")
    args = parser.parse_args()
    build(args.cache, args.out)
