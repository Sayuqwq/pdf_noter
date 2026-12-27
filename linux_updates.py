"""Signed, resumable updates for the portable Linux x86-64 reader."""
import json
import os
from pathlib import Path
import shutil
import tarfile
import tempfile
import time

from linux_boot import PLATFORM, atomic, manifest_at, matches, newer, parse_index, queue_path, safe_relative, verify
from release_channel import GithubSource, file_digest
from release_updates import ReleaseUpdates


class LinuxSource(GithubSource):
    channel_url = "https://raw.githubusercontent.com/Sayuqwq/pdf_noter/linux-stable/linux-channel.json"
    tag_prefix = "linux-v"


def extract(archive, dest, stop):
    """Only unpack the signed reader tree. Never write through archive links."""
    links = []
    size = 0
    seen = set()
    with tarfile.open(archive, "r|gz") as reader:
        for item in reader:
            if stop.is_set():
                raise OSError("更新已暂停。")
            relative = safe_relative(item.name)
            if relative.parts[0] != "PDFNoter" or len(relative.parts)<2:
                raise ValueError("无效的 Linux 便携包。")
            target = dest.joinpath(*relative.parts[1:])
            if item.isdir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            if target in seen or len(seen)>=50000:
                raise ValueError("更新文件列表无效。")
            seen.add(target)
            target.parent.mkdir(parents=True,exist_ok=True)
            if item.issym():
                links.append((target,item.linkname))
                continue
            size += item.size
            if not item.isfile() or item.size<0 or size>4*1024**3:
                raise ValueError("更新包内容无效。")
            with reader.extractfile(item) as src, target.open("xb") as dst:
                shutil.copyfileobj(src,dst,256*1024)
            target.chmod(0o755 if item.mode & 0o111 else 0o644)
    for target, link in links:
        if os.path.isabs(link):
            raise ValueError("更新包包含绝对链接。")
        (target.parent/link).resolve().relative_to(dest.resolve())
        target.symlink_to(link)


def reuse(active, directory, index, stop):
    """Reuse only signed, matching runtime files. Never copy documents or runtime caches."""
    files = manifest_at(directory,index)["files"]
    for name, record in files.items():
        relative = safe_relative(name)
        target = directory / relative
        if target.exists() or target.is_symlink():
            continue
        if stop.is_set():
            raise OSError("更新已暂停。")
        src = active / relative
        src.resolve().relative_to(active.resolve())
        if not matches(src,record):
            return False
        target.parent.resolve().relative_to(directory.resolve())
        target.parent.mkdir(parents=True, exist_ok=True)
        if src.is_symlink():
            target.symlink_to(os.readlink(src))
        else:
            try:
                os.link(src,target)
            except OSError:
                shutil.copy2(src,target)
    return True


class LinuxReleaseUpdates(ReleaseUpdates):
    platform = PLATFORM
    preference_file = "linux-release-channel.json"

    def __init__(self, data, desktop=False, root=None, active=None, source=None, key=None):
        active = Path(active or Path(__file__).resolve().parent.parent)
        root = Path(root or os.environ.get("PDF_NOTER_INSTALL_ROOT") or active).resolve()
        self.queue = queue_path(root)
        super().__init__(data,desktop=desktop,root=root,active=active,source=source or LinuxSource(),key=key)
        self.cache = self.queue/"downloads"

    def _pending(self):
        if not self.channel:
            return False
        try:
            pending = json.loads((self.queue/"pending.json").read_bytes())
            return (pending["signed"] == self.prefs["signed"] and
                    (self.queue/self.channel["index"]["sha256"]/"release-manifest.json").is_file())
        except (OSError,KeyError,TypeError,ValueError):
            return False

    def _download(self):
        channel = self.channel
        if not newer(channel,json.loads((self.active/"release-manifest.json").read_bytes())):
            raise ValueError("Linux 更新版本不匹配。")
        self.queue.mkdir(mode=0o700,parents=True,exist_ok=True)
        def report(stage, **metrics):
            with self.lock:
                self.progress = dict(stage=stage,updatedAt=round(time.time()*1000),**metrics)
        def fetch(desc):
            self.detail = desc["name"]
            report("prepare")
            return self.source.download(self.cache,channel["version"],desc,self.stop,progress=report)
        index = parse_index(fetch(channel["index"]).read_bytes(),channel)
        target = self.queue/channel["index"]["sha256"]
        for kind in ("app","full"):
            archive = fetch(index[kind])
            report("extract")
            with tempfile.TemporaryDirectory(dir=self.queue,prefix="download-") as temp:
                incoming = Path(temp)/"incoming"
                incoming.mkdir()
                extract(archive,incoming,self.stop)
                if kind == "app":
                    report("reuse")
                    if not reuse(self.active,incoming,index,self.stop):
                        continue
                report("verify")
                verify(incoming,index)
                if self.stop.is_set():
                    raise OSError("安装已暂停。")
                report("stage")
                if target.exists():
                    # Only a previously staged copy of this same version can be here.
                    if target.is_symlink() or target.resolve()==self.active.resolve():
                        raise ValueError("更新目录异常。")
                    target.rename(Path(temp)/"old")
                incoming.rename(target)
                atomic(self.queue/"pending.json",dict(index=index,signed=self.prefs["signed"]))
                break
        for record in (channel["index"], index["app"], index["full"]):
            (self.cache/record["sha256"]).unlink(missing_ok=True)
        self.detail="就绪，下次启动时更新。"
