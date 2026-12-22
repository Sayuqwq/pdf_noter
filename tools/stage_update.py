"""Publish a tested portable build to the local next-start queue."""
import argparse
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import time


ROOT = Path(__file__).resolve().parents[1]
HOSTS = ("PDFNoter.exe", "PDFNoterMCP.exe")
SLOT = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+-[a-f0-9]{64}\Z")


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def atomic_write(path, contents):
    with tempfile.NamedTemporaryFile(dir=str(path.parent), delete=False) as f:
        tmp = Path(f.name)
        f.write(contents)
        f.flush()
        os.fsync(f.fileno())
    try:
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


@contextmanager
def queue_lock(directory):
    import msvcrt
    with (directory / "queue.lock").open("a+b") as f:
        deadline = time.monotonic() + 120
        while True:
            f.seek(0)
            try:
                msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
                break
            except OSError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(.05)
        yield


def build_host(destination, mcp=False):
    compiler = Path(os.environ["WINDIR"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
    icon = ROOT / "packaging/PDFNoter.ico"
    icon_option = ["/win32icon:" + str(icon)] if icon.is_file() else []
    subprocess.run([str(compiler), "/nologo", "/optimize+", "/platform:x64",
                    "/target:" + ("exe" if mcp else "winexe"), "/define:" + ("MCP" if mcp else "READER"),
                    "/r:System.Web.Extensions.dll", "/r:System.Windows.Forms.dll", *icon_option,
                    "/out:" + str(destination), str(ROOT / "native/UpdateHost.cs")], check=True)


def build_hosts(out):
    for name in HOSTS:
        build_host(out/name, mcp=(name == HOSTS[1]))


READER_ENTRY = "_internal/native/reader-entry-v2.exe"
HOST_PROTOCOL = b"reader-handoff-v2\n"


def upgrade_reader_host(root, slot, temp, installed):
    retired = installed.parent / "reader-before-handoff.exe"
    if installed.read_bytes() == HOST_PROTOCOL:
        try:
            retired.unlink(missing_ok=True)
        except PermissionError:
            pass  # The outgoing host still has this image mapped.
        return
    incoming = temp / "reader-entry.exe"
    shutil.copyfile(slot / READER_ENTRY, incoming)
    dest = root / HOSTS[0]
    if digest(dest) != digest(incoming):
        # Windows allows renaming a mapped EXE, but cannot overwrite its mapped image.
        # Keep the retired image outside the staging temp dir until its process exits.
        try:
            os.replace(incoming, dest)
        except PermissionError:
            os.rename(dest, retired)
            try:
                os.replace(incoming, dest)
            except OSError:
                os.rename(retired, dest)
                raise
    atomic_write(installed, HOST_PROTOCOL)


def install_hosts(root, hosts, migrating):
    # First adoption only. A loaded Windows image can be renamed while existing
    # processes retain their handles. Its legacy name stays beside _internal.
    for name in HOSTS:
        dest = root / name
        legacy = root / name.replace(".exe", ".legacy.exe")
        if dest.exists() and (legacy.exists() or not migrating):
            continue
        if dest.exists():
            os.rename(dest, legacy)
        try:
            os.replace(hosts / name, dest)
        except OSError:
            if not dest.exists() and legacy.exists():
                os.rename(legacy, dest)
            raise


def runtime_file(name):
    return name in HOSTS or name.startswith(("_internal/", "browser/", "licenses/"))


def stage(release, root, immutable=False):
    release, root = release.resolve(), root.resolve()
    if release == root:
        raise ValueError("Select a separate tested release.")
    manifest = release / "release-manifest.json"
    raw = manifest.read_bytes()
    info = json.loads(raw)
    key = info["version"] + "-" + hashlib.sha256(raw).hexdigest()
    if info["application"] != "PDF Noter" or not SLOT.fullmatch(key):
        raise ValueError("Invalid portable release")
    files = info["files"]
    for required in (*HOSTS, "browser/chrome.exe", "_internal/web/index.html", "_internal/native/close_guard.dll"):
        if required not in files:
            raise ValueError("Incomplete release: " + required)
    queue = root / ".pdfnoter-updates"
    queue.mkdir(parents=True, exist_ok=True)
    state = queue / "state"
    installed = queue / "hosts-installed"
    with tempfile.TemporaryDirectory(dir=str(queue), prefix="stage-") as temp:
        temp = Path(temp)
        slot = temp / key
        slot.mkdir()
        for name, expected in files.items():
            src = (release / name).resolve()
            src.relative_to(release)
            if not re.fullmatch(r"[a-f0-9]{64}", expected) or src == release:
                raise ValueError("Invalid release file: " + name)
            if runtime_file(name):
                dest = (slot / name).resolve()
                dest.relative_to(slot)
                dest.parent.mkdir(parents=True, exist_ok=True)
                if immutable:
                    try:
                        os.link(src, dest)
                    except OSError:
                        shutil.copyfile(src, dest)
                else:
                    shutil.copyfile(src, dest)
                src = dest
            if digest(src) != expected:
                raise ValueError("Release hash mismatch: " + name)
        (slot / "release-manifest.json").write_bytes(raw)
        (slot / "use.lock").touch()
        if not installed.is_file() or any(not (root / name).is_file() for name in HOSTS):
            build_hosts(temp)
        with queue_lock(queue):
            if state.exists():
                current, pending, previous = state.read_text(encoding="ascii").splitlines()
            else:
                existing = [(root / n).is_file() for n in HOSTS]
                if any(existing) and (not all(existing) or not (root / "release-manifest.json").is_file()):
                    raise ValueError("Incomplete original installation")
                current, pending, previous = ("legacy" if all(existing) else key), "", ""
            for item in (current, pending, previous):
                if item and item != "legacy" and not SLOT.fullmatch(item):
                    raise ValueError("Invalid update state")
            versions = [s.split("-")[0] for s in (current, pending) if SLOT.fullmatch(s)]
            if current == "legacy":
                versions.append(json.loads((root / "release-manifest.json").read_bytes())["version"])
            version = lambda value: tuple(map(int, value.split(".")))
            if any(version(v) > version(info["version"]) for v in versions):
                raise ValueError("A newer version is already installed or queued")
            if not (queue / "reader.use").exists():
                (queue / "reader.use").touch()
            final = queue / key
            hashes = {n:h for n,h in files.items() if runtime_file(n)}
            hashes["release-manifest.json"] = hashlib.sha256(raw).hexdigest()
            if final.is_dir() and not all((final / n).is_file() and digest(final / n) == h for n,h in hashes.items()):
                if key in (current, previous):
                    raise ValueError("Existing active or rollback version failed verification")
                with (final / "use.lock").open("r+b"):
                    pass
                os.rename(final, temp / "damaged")
            if not final.exists():
                os.rename(slot, final)
            if not installed.is_file() or any(not (root / n).is_file() for n in HOSTS):
                install_hosts(root, temp, current == "legacy")
                installed.touch()
            if READER_ENTRY in files:
                upgrade_reader_host(root, final, temp, installed)
            pending = "" if key == current else key
            atomic_write(state, ("%s\n%s\n%s\n" % (current, pending, previous)).encode("ascii"))
            # Delete only our own obsolete slots. An open MCP or reader retains
            # a read lease. Defer its cleanup to a subsequent publication.
            for old in queue.iterdir():
                if not SLOT.fullmatch(old.name) or old.name in (current, pending, previous) or not old.is_dir():
                    continue
                if old.resolve().parent != queue.resolve() or not (old / "use.lock").is_file():
                    continue
                try:
                    with (old / "use.lock").open("r+b"):
                        pass
                    shutil.rmtree(old)
                except OSError:
                    pass
    return key


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--release", type=Path, default=ROOT / "dist/PDFNoter")
    parser.add_argument("--install-dir", type=Path, default=ROOT)
    args = parser.parse_args()
    print("Queued for next start:", stage(args.release, args.install_dir))
