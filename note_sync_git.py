"""Isolated native Git repository and authenticated smart-HTTP transport."""

from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from uuid import UUID


class SyncError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def base_url(value):
    if not value:
        return ""
    value = str(value).strip().rstrip("/")
    url = urllib.parse.urlsplit(value)
    if (
        url.scheme not in ("https", "http")
        or not url.hostname
        or url.username is not None
        or url.password is not None
        or url.query
        or url.fragment
        or "\\" in value
        or any(ord(c) < 33 for c in value)
    ):
        raise SyncError("请输入有效的 HTTP(S) 服务地址。")
    return value


def origin(value):
    url = urllib.parse.urlsplit(base_url(value))
    try:
        return url.scheme, (url.hostname or "").lower(), url.port or (443 if url.scheme == "https" else 80)
    except ValueError as e:
        raise SyncError("服务端口无效。") from e


def note_path(value):
    if not isinstance(value, str) or not value.startswith("/") or len(value) > 1024:
        raise SyncError("笔记路径应以 / 开头。")
    parts = value[1:].split("/")
    if any(
        not part
        or part in (".", "..")
        or "\\" in part
        or len(part.encode("utf-8")) > 255
        or any(ord(c) < 32 or ord(c) == 127 for c in part)
        for part in parts
    ):
        raise SyncError("笔记路径含有无效目录。")
    return value


def resource_url(url, relative):
    if not isinstance(relative, str) or not re.fullmatch(r"git/[0-9a-f]{64}\.git", relative):
        raise SyncError("服务器返回了意外的 Git 地址。", 502)
    return base_url(url) + "/" + relative


class Remote:
    def __init__(self, url, token):
        self.url, self.token = base_url(url), token
        if not self.url or not token:
            raise SyncError("请先为此服务地址配置访问令牌。", 401)

    def request(self, path=None, sha=None):
        url = self.url + "/api/notes"
        data = None
        if sha is not None:
            data = json.dumps({"path": note_path(path), "sha256": sha}).encode()
        elif path is not None:
            url += "?" + urllib.parse.urlencode({"path": note_path(path)})
        req = urllib.request.Request(
            url,
            data=data,
            headers={
                "Authorization": "Bearer " + self.token,
                "Content-Type": "application/json",
                "Accept": "application/json",
            },
        )
        try:
            with urllib.request.build_opener(NoRedirect()).open(req, timeout=20) as response:
                body = response.read(8 * 1024 * 1024 + 1)
                if len(body) > 8 * 1024 * 1024:
                    raise SyncError("服务目录过大。", 502)
                return json.loads(body)
        except urllib.error.HTTPError as e:
            messages = {
                401: "同步认证失败，请检查该地址的令牌。",
                403: "服务拒绝访问。",
                404: "远端没有该笔记路径。",
                409: "远端此路径已绑定其他 PDF。",
            }
            raise SyncError(messages.get(e.code, "笔记服务请求失败。"), e.code) from e
        except (OSError, ValueError) as e:
            raise SyncError("连接笔记服务失败。", 503) from e


def executable():
    candidates = []
    if os.environ.get("PDF_NOTER_GIT"):
        candidates.append(Path(os.environ["PDF_NOTER_GIT"]))
    for root in [
        getattr(sys, "_MEIPASS", None),
        os.environ.get("PDF_NOTER_INSTALL_ROOT"),
        Path(__file__).parent.parent,
    ]:
        if root:
            candidates.extend(
                Path(root) / "git" / relative for relative in ("cmd/git.exe", "bin/git.exe", "bin/git")
            )
    for path in candidates:
        if path.is_file():
            return str(path)
    git = shutil.which("git")
    if git:
        return git
    raise SyncError("找不到随包 Git。", 503)


def oid(value):
    if not isinstance(value, str) or not re.fullmatch(r"[a-f0-9]{40}(?:[a-f0-9]{24})?", value):
        raise SyncError("Git 提交标识无效。", 422)
    return value


class Repository:
    def __init__(self, directory, name, device):
        self.root = Path(directory)
        self.device = str(UUID(device))
        self.name = name or self.device[:8]
        self.root.mkdir(parents=True, exist_ok=True)
        self.config_home = self.root / "client-home"
        self.config_home.mkdir(exist_ok=True, mode=0o700)
        if not (self.root / "HEAD").exists():
            self.run("init", "--bare", "-q")

    def run(self, *args, token=None, extra=None, data=None, allowed=(0,), out=None):
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith("GIT_")}
        env.update(
            GIT_TERMINAL_PROMPT="0",
            GIT_CONFIG_NOSYSTEM="1",
            GIT_CONFIG_GLOBAL=os.devnull,
            HOME=str(self.config_home),
            XDG_CONFIG_HOME=str(self.config_home),
            GIT_AUTHOR_NAME=self.name,
            GIT_COMMITTER_NAME=self.name,
            GIT_AUTHOR_EMAIL=self.device + "@pdfnoter.invalid",
            GIT_COMMITTER_EMAIL=self.device + "@pdfnoter.invalid",
        )
        settings = {
            "core.hooksPath": os.devnull,
            "http.followRedirects": "false",
            "credential.helper": "",
            "protocol.allow": "never",
            "protocol.https.allow": "always",
            "protocol.http.allow": "always",
            "core.autocrlf": "false",
            "gc.auto": "0",
            "fetch.fsckObjects": "true",
            "transfer.fsckObjects": "true",
        }
        if token:
            settings["http.extraHeader"] = "Authorization: Bearer " + token
        for n, (k, v) in enumerate(settings.items()):
            env["GIT_CONFIG_KEY_" + str(n)] = k
            env["GIT_CONFIG_VALUE_" + str(n)] = v
        env["GIT_CONFIG_COUNT"] = str(len(settings))
        if extra:
            env.update(extra)
        cmd = [executable(), "--git-dir=" + str(self.root), *map(str, args)]
        try:
            res = subprocess.run(
                cmd,
                cwd=self.root,
                env=env,
                input=data,
                stdout=out if out is not None else subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=600,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except (OSError, subprocess.TimeoutExpired) as e:
            raise SyncError("Git 操作超时或未能启动。", 503) from e
        if res.returncode not in allowed:
            msg = res.stderr.decode("utf-8", "replace").lower()
            if (
                "non-fast-forward" in msg
                or "fetch first" in msg
                or "failed to update ref" in msg
                or "stale info" in msg
                or "cannot lock ref" in msg
            ):
                raise SyncError("另一台设备先推送了新提交，请重新获取。", 409)
            if "401" in msg or "authentication failed" in msg:
                raise SyncError("Git 认证失败。", 401)
            if "pre-receive hook declined" in msg or "remote rejected" in msg:
                raise SyncError("服务器拒绝了这次提交，请核对 PDF 身份和分支。", 422)
            raise SyncError(
                "Git 操作失败："
                + res.stderr.decode("utf-8", "replace").replace(token or "\x00", "…").strip()[:350],
                503,
            )
        return res.returncode, res.stdout

    def head(self, ref):
        code, raw = self.run("rev-parse", "--verify", "-q", ref, allowed=(0, 1))
        return oid(raw.decode().strip()) if code == 0 else None

    def fetch(self, url, token):
        self.run("fetch", "--no-tags", "--prune", url, "+refs/heads/*:refs/remotes/peer/*", token=token)
        return self.head("refs/remotes/peer/main")

    def commit(self, directory, parents, description):
        parents = list(dict.fromkeys(oid(p) for p in parents if p))
        with tempfile.TemporaryDirectory(dir=self.root) as tmp:
            extra = {"GIT_INDEX_FILE": str(Path(tmp) / "index"), "GIT_WORK_TREE": str(directory)}
            # The index is empty, so no files from an older tree can survive deletions.
            self.run("add", "--force", "--all", ":/", extra=extra)
            tree = oid(self.run("write-tree", extra=extra)[1].decode().strip())
        parents = [
            p
            for p in parents
            if not any(
                p != q and self.run("merge-base", "--is-ancestor", p, q, allowed=(0, 1))[0] == 0
                for q in parents
            )
        ]
        if len(parents) == 1 and self.head(parents[0] + "^{tree}") == tree:
            return parents[0]
        args = [arg for p in parents for arg in ("-p", p)]
        return oid(
            self.run("commit-tree", tree, *args, "-F", "-", data=(description + "\n").encode())[1]
            .decode()
            .strip()
        )

    def push(self, url, token, commit, ref):
        if ref not in ("refs/heads/main", "refs/heads/devices/" + self.device):
            raise ValueError("unexpected ref")
        self.run("push", "--porcelain", url, oid(commit) + ":" + ref, token=token)
        self.run("update-ref", ref, commit)
        self.run("update-ref", "refs/remotes/peer/" + ref[len("refs/heads/") :], commit)

    def materialize(self, commit, directory):
        target = Path(directory)
        target.mkdir(parents=True, exist_ok=True)
        if any(target.iterdir()):
            raise SyncError("Git 快照目录不为空。")
        _, raw = self.run("ls-tree", "-rz", "--full-tree", "--long", oid(commit))
        entries = []
        total = 0
        for entry in raw.split(b"\0"):
            if not entry:
                continue
            header, bname = entry.split(b"\t", 1)
            mode, kind, blob, length = header.split()
            name = bname.decode("utf-8")
            parts = name.split("/")
            if (
                mode != b"100644"
                or kind != b"blob"
                or not parts
                or any(
                    not p
                    or p in (".", "..")
                    or p.lower().startswith(".git")
                    or any(ord(c) < 32 or c in '\\:<>"|?*' for c in p)
                    or p.endswith((" ", "."))
                    or p.split(".")[0].upper()
                    in {
                        "CON",
                        "PRN",
                        "AUX",
                        "NUL",
                        *["COM" + str(i) for i in range(1, 10)],
                        *["LPT" + str(i) for i in range(1, 10)],
                    }
                    for p in parts
                )
            ):
                raise SyncError("远端笔记包含无效的 Git 文件。", 422)
            total += int(length)
            if total > 16 * 1024**3 or len(entries) >= 150000:
                raise SyncError("远端笔记超过容量限制。", 413)
            entries.append((name, oid(blob.decode()), int(length)))
        # Both the archive and extracted files live on this volume until validation completes.
        if total * 2 + 32 * 1024**2 > shutil.disk_usage(target).free:
            raise SyncError("本地磁盘空间不足。", 507)
        # Stream one archive rather than starting a separate Git process for each annotation asset.
        import tarfile

        with tempfile.TemporaryFile(dir=target.parent) as archive:
            self.run("archive", "--format=tar", commit, out=archive)
            archive.seek(0)
            expected = {name: size for name, _, size in entries}
            with tarfile.open(fileobj=archive, mode="r|") as tar:
                for member in tar:
                    if member.isdir():
                        continue
                    if (
                        not member.isfile()
                        or member.name not in expected
                        or member.size != expected.pop(member.name)
                    ):
                        raise SyncError("远端快照目录与 Git 树不一致。", 422)
                    path = target.joinpath(*PurePosixPath(member.name).parts)
                    path.parent.mkdir(parents=True, exist_ok=True)
                    with path.open("xb") as stream, tar.extractfile(member) as source:
                        shutil.copyfileobj(source, stream)
            if expected:
                raise SyncError("远端快照文件缺失。", 422)
        return target

    def history(self, limit=80):
        refs = {}
        for line in (
            self.run("for-each-ref", "--format=%(objectname) %(refname)", "refs/heads", "refs/remotes/peer")[1]
            .decode()
            .splitlines()
        ):
            tip, ref = line.split(" ", 1)
            short = ref.split("/", 3)[3] if ref.startswith("refs/remotes/peer/") else ref[len("refs/heads/") :]
            if short not in refs.setdefault(tip, []):
                refs[tip].append(short)
        if not refs:
            return []
        _, records = self.run(
            "log", "--topo-order", "-n", str(limit), "--format=%H%x00%P%x00%an%x00%ae%x00%aI%x00%s", *refs
        )
        rows = []
        for line in records.decode("utf-8", "replace").splitlines():
            fields = line.split("\0")
            if len(fields) != 6:
                continue
            h, p, name, email, date, msg = fields
            rows.append(
                dict(
                    oid=h,
                    parents=p.split(),
                    device=name,
                    deviceId=email.partition("@")[0],
                    date=date,
                    subject=msg,
                    refs=refs.get(h, []),
                )
            )
        return rows
