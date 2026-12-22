"""Stage pinned Git clients independently of Git installed on the build or reading computer."""
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import tarfile
import tempfile
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]
LOCK = ROOT / "packaging/sync-git.json"


def package(item, cache):
    cache = Path(cache)
    cache.mkdir(parents=True, exist_ok=True)
    target = cache / item["url"].rsplit("/", 1)[1]

    def matches(path):
        h = hashlib.sha256()
        with path.open("rb") as f:
            for chunk in iter(lambda: f.read(1024 * 1024), b""):
                h.update(chunk)
        return h.hexdigest() == item["sha256"]

    if not target.is_file() or not matches(target):
        with tempfile.TemporaryDirectory(dir=cache) as tmp:
            part = Path(tmp) / target.name
            request = urllib.request.Request(item["url"], headers={"User-Agent": "PDFNoter-build"})
            with urllib.request.urlopen(request, timeout=90) as src, part.open("wb") as out:
                shutil.copyfileobj(src, out)
            if not matches(part):
                raise ValueError("Git runtime checksum mismatch: " + target.name)
            os.replace(part, target)
    return target


def stage_windows(destination):
    locked = json.loads(LOCK.read_bytes())["windows"]
    archive = package(locked, ROOT / "artifacts/sync-deps")
    dest = Path(destination)
    with zipfile.ZipFile(archive) as src:
        for item in src.infolist():
            path = PurePosixPath(item.filename)
            if path.is_absolute() or ".." in path.parts or ":" in item.filename or "\\" in item.filename:
                raise ValueError("Invalid Git runtime path")
            # MinGit includes a zlib reference manual. Ship its license and runtime,
            # and keep the reader's distribution-wide no-PDF check intact.
            if path.suffix.lower() == ".pdf" and "doc" in path.parts:
                (dest / path).unlink(missing_ok=True)
                continue
            src.extract(item, dest)
    if not (dest / "cmd/git.exe").is_file():
        raise ValueError("Missing MinGit executable")
    shutil.copyfile(LOCK, dest / "bundle-sources.json")


def linux_files(cache):
    """Yield native Git, the HTTP helper and their private musl dependency closure."""
    shared = {}
    for pkg in json.loads(LOCK.read_bytes())["linux"]:
        with tarfile.open(package(pkg, cache), "r:gz", ignore_zeros=True) as archive:
            for entry in archive:
                path = PurePosixPath(entry.name)
                if path.parent.as_posix() in {"lib", "usr/lib"} and ".so" in path.name:
                    if entry.isfile():
                        shared[path.name] = archive.extractfile(entry).read()
                    elif entry.issym() or entry.islnk():
                        shared[path.name] = PurePosixPath(entry.linkname).name
                elif entry.isfile():
                    dest = {"usr/bin/git": "git/native/git", "usr/libexec/git-core/git-remote-http": "git/native/git-remote-http",
                            "etc/ssl/certs/ca-certificates.crt": "git/certs.pem"}.get(entry.name)
                    if dest:
                        yield dest, archive.extractfile(entry).read(), 0o755 if "/native/" in dest else 0o644
                    elif entry.name.startswith("usr/share/licenses/"):
                        yield "git/licenses/" + entry.name[len("usr/share/licenses/"):], archive.extractfile(entry).read(), 0o644
    for name, value in shared.items():
        if isinstance(value, str):
            yield "git/lib/" + name, value, None
        else:
            yield "git/lib/" + name, value, 0o755
    wrapper = """#!/bin/sh
base=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd) || exit 1
export GIT_EXEC_PATH="$base/bin"
export PATH="$base/bin:$PATH"
export GIT_SSL_CAINFO="${GIT_SSL_CAINFO:-$base/certs.pem}"
case "${0##*/}" in
  git) tool=git ;;
  git-remote-http|git-remote-https) tool=git-remote-http ;;
  *) exit 1 ;;
esac
exec "$base/lib/ld-musl-x86_64.so.1" --library-path "$base/lib" "$base/native/$tool" "$@"
"""
    for name in ("git", "git-remote-http", "git-remote-https"):
        yield "git/bin/" + name, wrapper.encode(), 0o755
    yield "git/bundle-sources.json", LOCK.read_bytes(), 0o644
