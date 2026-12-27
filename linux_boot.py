"""Stable Linux launcher. Only a verified, successfully started reader advances the slot."""
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import secrets
import stat
import subprocess
import sys
import tempfile
import time

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from release_channel import HASH, KEY_FILE, asset, encode, file_digest, unpack_channel


PLATFORM = "linux-x86_64"
IDENTITY = ("version", "revision", "sequence", "languageUpdate", "platform")


def user_data():
    return Path(os.getenv("XDG_DATA_HOME") or Path.home()/".local/share") / "PDFNoter"


def queue_path(root):
    if os.access(root, os.W_OK) or (root/".pdfnoter-updates/state.json").is_file():
        return root/".pdfnoter-updates"
    return user_data()/"linux-updates"/hashlib.sha256(os.fsencode(root)).hexdigest()[:24]


def atomic(path, obj):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        tmp = Path(f.name)
        f.write(encode(obj))
        f.flush()
        os.fsync(f.fileno())
    try:
        tmp.replace(path)
    finally:
        tmp.unlink(missing_ok=True)


def parse_index(raw, channel):
    desc = channel["index"]
    if len(raw) != desc["size"] or hashlib.sha256(raw).hexdigest() != desc["sha256"]:
        raise ValueError("Linux 更新索引校验失败。")
    index = json.loads(raw)
    if (index.get("format") != 1 or channel["platform"] != PLATFORM or
            any(index[k] != channel[k] for k in IDENTITY) or not HASH.fullmatch(index["manifest"])):
        raise ValueError("Linux 更新版本不匹配。")
    for kind in ("full", "app"):
        asset(index[kind])
    return index


def safe_relative(name):
    path = PurePosixPath(name)
    if not path.parts or path.is_absolute() or ".." in path.parts or str(path)!=name or "\\" in name:
        raise ValueError("Linux 更新路径无效。")
    return path


def manifest_at(directory, index):
    raw = (directory/"release-manifest.json").read_bytes()
    if hashlib.sha256(raw).hexdigest() != index["manifest"]:
        raise ValueError("Linux 运行文件清单校验失败。")
    manifest = json.loads(raw)
    if (any(manifest[k] != index[k] for k in IDENTITY) or manifest["publicSequence"] != index["sequence"]
            or not {"app/service.py","electron/electron","python/bin/python3","desktop/main.cjs",
                    "app/web/index.html","app/packaging/ocr-component.sha256"} <= manifest["files"].keys()):
        raise ValueError("Linux 运行文件清单不完整。")
    return manifest


def matches(path, record):
    kind, expected = record
    if kind == "symlink":
        return path.is_symlink() and os.readlink(path) == expected
    return (not path.is_symlink() and path.is_file()
            and bool(path.stat().st_mode & stat.S_IXUSR) == bool(kind & stat.S_IXUSR)
            and file_digest(path) == expected)


def verify(directory, index):
    files = manifest_at(directory, index)["files"]
    actual = {p.relative_to(directory).as_posix() for p in directory.rglob("*")
              if p.is_symlink() or not p.is_dir()}
    if actual != set(files) | {"release-manifest.json"}:
        raise ValueError("Linux 更新目录中的文件不完整或包含额外文件。")
    for name, record in files.items():
        path = directory/safe_relative(name)
        path.resolve().relative_to(directory.resolve())
        if not matches(path, record):
            raise ValueError("Linux 更新文件校验失败：" + name)


def read_state(queue):
    try:
        data = json.loads((queue/"state.json").read_bytes())
        if isinstance(data, dict) and all(k is None or isinstance(k,str) and HASH.fullmatch(k)
                                          for k in (data.get("active"),data.get("previous"))):
            return data
    except (ValueError,OSError):
        pass
    return {}


def live_reader():
    try:
        pid = json.loads((user_data()/"server-runtime.json").read_bytes())["ownerPID"]
        return (type(pid) is int and pid>0 and
                Path("/proc",str(pid),"exe").resolve().name=="electron")
    except (KeyError, TypeError, ValueError, OSError):
        return False


def command(directory, mode, args):
    if mode == "reader":
        cmd = [str(directory/"electron/electron"),str(directory/"desktop"),*args]
        return ["zypak-wrapper",*cmd] if Path("/.flatpak-info").exists() else cmd
    script = {"mcp":"pdf_noter_mcp.py", "sync":"note_sync_worker.py"}[mode]
    return [str(directory/"python/bin/python3"),"-B","-E","-s",str(directory/"app"/script),*args]


def trial(root, queue, pending, state, args):
    ready = queue/("boot-"+secrets.token_hex(16))
    child = None
    try:
        update = json.loads(pending.read_bytes())
        channel = unpack_channel(update["signed"], json.loads(KEY_FILE.read_bytes()), PLATFORM)
        index = parse_index(encode(update["index"]),channel)
        key = channel["index"]["sha256"]
        current = queue/state["active"] if state.get("active") else root
        base = json.loads((current/"release-manifest.json").read_bytes())
        if not newer(index, base):
            raise ValueError("过期的 Linux 更新")
        candidate = queue/key
        if candidate.is_symlink():
            raise ValueError("更新目录无效")
        verify(candidate,index)
        child = subprocess.Popen(command(candidate,"reader",args),
            env=dict(os.environ, PDF_NOTER_TRIAL_READY=str(ready)))
        deadline = time.monotonic()+75
        while time.monotonic()<deadline and child.poll() is None:
            if ready.is_file():
                atomic(queue/"state.json",dict(active=key,previous=state.get("active")))
                return child
            time.sleep(.1)
        raise RuntimeError("新版没有在启动期限内就绪")
    except Exception as error:
        if child is not None and child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=6)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
        with (queue/"update.log").open("a",encoding="utf-8") as log:
            print(time.strftime("%Y-%m-%d %H:%M:%S"), "启动回退", str(error)[:300], file=log)
        return None
    finally:
        ready.unlink(missing_ok=True)
        pending.unlink(missing_ok=True)


def newer(candidate, installed):
    a = tuple(map(int,candidate["version"].split(".")))
    b = tuple(map(int,installed["version"].split(".")))
    return ((a>b and candidate["sequence"]>installed["sequence"] and
             candidate["languageUpdate"]>=installed["languageUpdate"]) or
            (a==b and candidate["sequence"]==installed["sequence"] and
             candidate["revision"]==installed["revision"] and
             candidate["languageUpdate"]>installed["languageUpdate"]))


def main():
    import fcntl
    mode, *args = sys.argv[1:]
    root = Path(__file__).resolve().parents[1]
    os.environ["PDF_NOTER_INSTALL_ROOT"] = str(root)
    queue = queue_path(root)
    pending = queue/"pending.json"
    child = None
    if mode=="reader" and pending.is_file() and not live_reader():
        with (queue/"activate.lock").open("a+b") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if pending.is_file() and not live_reader():
                child = trial(root,queue,pending,read_state(queue),args)
    if child is not None:
        return child.wait()
    slot = read_state(queue).get("active")
    active = queue/slot if slot and (queue/slot/"desktop/main.cjs").is_file() else root
    cmd = command(active,mode,args)
    os.execvp(cmd[0],cmd)


if __name__ == "__main__":
    sys.exit(main())
