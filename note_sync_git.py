"""Isolated native Git repository and authenticated smart-HTTP transport."""

from contextlib import contextmanager
import hashlib
import http.client
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import socket
import ssl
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


class RemoteIssue(SyncError):
    """Failure of the configured service, distinct from local I/O or a note conflict."""

    def __init__(self, message="暂时无法连接互联服务器。", status=503, kind="offline"):
        super().__init__(message, status)
        self.kind = kind


def transport_error(error):
    reason = getattr(error, "reason", error)
    if isinstance(reason, ssl.SSLCertVerificationError):
        return RemoteIssue("服务器证书校验失败，请检查互联地址及证书。", 422, "certificate")
    if isinstance(reason, socket.gaierror):
        return RemoteIssue("无法解析互联服务器的地址，请检查地址和网络。")
    if isinstance(reason, (socket.timeout, TimeoutError)):
        return RemoteIssue("连接互联服务器超时。", 504)
    return RemoteIssue()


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
        result = self._request(url, data)
        if not isinstance(result,dict) or (path is None and not isinstance(result.get("notes"),list)):
            raise RemoteIssue("未收到有效的互联目录，请检查服务地址。",422,"address")
        return result

    def devices(self, device, alias):
        payload = json.dumps({"deviceId":device, "alias":alias}).encode()
        return self._request(self.url + "/api/devices", payload)

    def _request(self, url, data):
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
            with urllib.request.build_opener(NoRedirect()).open(req, timeout=6) as response:
                body = response.read(8 * 1024 * 1024 + 1)
                if len(body) > 8 * 1024 * 1024:
                    raise SyncError("服务目录过大。", 502)
                return json.loads(body)
        except urllib.error.HTTPError as e:
            if e.code == 404 and url.endswith("/api/notes"):
                raise RemoteIssue("当前地址没有提供笔记互联服务，请检查远端地址。",404,"address") from e
            if e.code in (401, 403):
                raise RemoteIssue("互联服务器拒绝访问，请核对认证令牌和权限。", e.code, "auth") from e
            if e.code in (408, 429) or 500 <= e.code < 600:
                raise RemoteIssue("互联服务器暂时不可用（HTTP %d）。" % e.code, e.code) from e
            messages = {
                404: "远端没有该笔记路径。",
                409: "远端此路径已绑定其他 PDF。",
            }
            raise SyncError(messages.get(e.code, "笔记服务请求失败。"), e.code) from e
        except (OSError, http.client.HTTPException) as e:
            raise transport_error(e) from e
        except ValueError as e:
            raise RemoteIssue("互联服务器返回了无效数据，请检查服务地址。", 422, "address") from e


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
        self.progress = None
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
            if not self.progress:
                settings["http.lowSpeedLimit"] = "1"
                settings["http.lowSpeedTime"] = "60"
        for n, (k, v) in enumerate(settings.items()):
            env["GIT_CONFIG_KEY_" + str(n)] = k
            env["GIT_CONFIG_VALUE_" + str(n)] = v
        env["GIT_CONFIG_COUNT"] = str(len(settings))
        if extra:
            env.update(extra)
        cmd = [executable(), "--git-dir=" + str(self.root), *map(str, args)]
        options = dict(
            cwd=self.root, env=env, timeout=600, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)
        )
        try:
            if self.progress and args[0] in ("fetch", "push"):
                from note_sync_progress import run_transfer

                res = run_transfer(cmd, self.progress, token=token, **options)
            else:
                res = subprocess.run(
                    cmd, input=data, stdout=out if out is not None else subprocess.PIPE,
                    stderr=subprocess.PIPE, **options,
                )
        except (OSError, subprocess.TimeoutExpired) as e:
            if token and isinstance(e, subprocess.TimeoutExpired):
                raise RemoteIssue("与互联服务器的 Git 传输超时。",504) from e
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
            if "authentication failed" in msg or re.search(r"(?:error:|http)\s*40[13]\b",msg):
                raise RemoteIssue("Git 认证失败，请核对令牌和权限。", 401, "auth")
            if token and ("certificate problem" in msg or "certificate verification failed" in msg):
                raise RemoteIssue("服务器证书校验失败，请检查互联地址及证书。", 422, "certificate")
            if token and (any(key in msg for key in (
                    "could not resolve host", "couldn't resolve host", "failed to connect", "couldn't connect",
                    "connection refused", "connection reset", "connection timed out", "operation timed out",
                    "network is unreachable", "empty reply", "unexpected disconnect", "early eof",
                    "connection was reset", "connection was aborted", "operation too slow", "curl 18",
                    "remote end hung up unexpectedly", "recv failure", "send failure"))
                    or re.search(r"(?:error:|http)\s*(?:408|429|5\d\d)\b",msg)):
                raise RemoteIssue("与互联服务器的 Git 传输中断。")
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

    def object_author(self, commit, identifier):
        """Follow just this object's history. Git follows the matching parent of a merge."""
        from note_sync_snapshot import _name

        path = "notes/" + _name(identifier)
        commit = oid(commit)
        code, raw = self.run("show", commit + ":" + path, allowed=(0, 128))
        if code:
            return None
        note = json.loads(raw)
        if note.get("id") != identifier:
            return None
        _, info = self.run("log", "-1", "--format=%ae%x00%an%x00%aI", commit, "--", path)
        if not info.strip():
            return None
        email, name, date = info.decode("utf-8","replace").strip().split("\0")
        device, _, domain = email.partition("@")
        return dict(device=device if domain == "pdfnoter.invalid" else "", alias=name[:80],
                    date=date, stamp=note.get("updatedAt") or note.get("createdAt") or "")

    def fetch(self, url, token):
        self.run("fetch", "--no-tags", "--prune", url, "+refs/heads/*:refs/remotes/peer/*", token=token)
        return self.head("refs/remotes/peer/main")

    @property
    def scratch(self):
        from note_sync_store import sync_scratch
        return sync_scratch(self.root)

    def commit(self, directory, parents, description):
        parents = list(dict.fromkeys(oid(p) for p in parents if p))
        with tempfile.TemporaryDirectory(dir=self.scratch) as tmp:
            extra = {"GIT_INDEX_FILE": str(Path(tmp) / "index"), "GIT_WORK_TREE": str(directory)}
            # The index is empty, so no files from an older tree can survive deletions.
            self.run("add", "--force", "--all", ":/", extra=extra)
            tree = oid(self.run("write-tree", extra=extra)[1].decode().strip())
        return self.commit_tree(tree, parents, description)

    def commit_tree(self, tree, parents, description):
        parents = list(dict.fromkeys(oid(p) for p in parents if p))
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

    def tree_entries(self, commit):
        entries = {}
        for line in self.run("ls-tree", "-rz", "--full-tree", oid(commit))[1].split(b"\0"):
            if not line:
                continue
            header, name = line.split(b"\t", 1)
            mode, kind, blob = header.split()
            if mode != b"100644" or kind != b"blob" or len(entries) >= 150000:
                raise SyncError("远端笔记包含无效的 Git 文件。",422)
            entries[name.decode("utf-8")] = oid(blob.decode("ascii"))
        return entries

    def commit_snapshot(self, snapshot, directory, parents, description, *, reference=None):
        """Stage verified binary files and bounded JSON without a file per annotation."""
        from note_sync_snapshot import _files, _manifest_bytes, _name, json_bytes, validate

        validate(snapshot)
        known = reference or {}
        index, missing = bytearray(), bytearray()
        docs = snapshot["annotations"]
        def add(name, raw):
            blob = hashlib.sha1(b"blob %d\0" % len(raw) + raw).hexdigest()
            if known.get(name) != blob:
                # Only length-framed data is supplied to fast-import. It never
                # receives a user-specified command, ref name, path or author.
                missing.extend(b"blob\ndata %d\n" % len(raw))
                missing.extend(raw)
                missing.extend(b"\n")
            index.extend(("100644 "+blob+"\t"+name+"\0").encode("ascii"))
        for n,note in enumerate(docs,1):
            add("notes/"+_name(note["id"]),json_bytes(note))
            if self.progress and (n%128==0 or n==len(docs)):
                self.progress("index",items=n,itemTotal=len(docs))
        add("manifest.json",_manifest_bytes(snapshot))
        add("ai-history.json",json_bytes(snapshot["aiHistory"]))
        if missing:
            missing.extend(b"done\n")
            self.run("fast-import","--quiet","--done",data=bytes(missing))
        with tempfile.TemporaryDirectory(dir=self.scratch) as tmp:
            extra = {"GIT_INDEX_FILE":str(Path(tmp)/"index"), "GIT_WORK_TREE":str(directory)}
            paths = b"".join(name.encode("utf8")+b"\0" for name,_ in _files(snapshot))
            self.run("add","--force","--pathspec-from-file=-","--pathspec-file-nul",extra=extra,data=paths)
            self.run("update-index","-z","--index-info",extra=extra,data=bytes(index))
            tree = oid(self.run("write-tree",extra=extra)[1].decode().strip())
        return self.commit_tree(tree,parents,description)

    def push(self, url, token, commit, ref):
        if ref not in ("refs/heads/main", "refs/heads/devices/" + self.device):
            raise ValueError("unexpected ref")
        # Keep ref rejection diagnostics on stderr, which the progress reader drains.
        self.run("push", url, oid(commit) + ":" + ref, token=token)
        self.run("update-ref", ref, commit)
        self.run("update-ref", "refs/remotes/peer/" + ref[len("refs/heads/") :], commit)

    def changed_notes(self, base, tip, local, directory):
        """Fast-forward small edits only if every local file matches the applied base."""
        from note_sync_snapshot import JSON_LIMIT, _name, git_blob_ids, validate

        before = self.tree_entries(base)
        if not before or before != git_blob_ids(local, directory):
            return None
        after = self.tree_entries(tip)
        if not after or after.keys() != before.keys():
            return None
        changed = {name:blob for name, blob in after.items() if before[name] != blob}
        if not changed:
            return local
        if len(changed)>256 or any(not name.startswith("notes/") for name in changed):
            return None
        # Bound blob sizes before reading any new content. No filenames from
        # the remote are passed to Git or used to construct filesystem paths.
        query = "".join(blob+"\n" for blob in changed.values()).encode("ascii")
        info = self.run("cat-file", "--batch-check", data=query)[1].splitlines()
        sizes = []
        for raw, blob in zip(info, changed.values()):
            key, kind, size = raw.split()
            if key.decode("ascii") != blob or kind != b"blob" or not size.isdigit():
                raise SyncError("Git 批注对象校验失败。",422)
            sizes.append(int(size))
        if len(info)!=len(changed) or sum(sizes)>JSON_LIMIT:
            raise SyncError("Git 批注记录缺失或超过大小限制。",422)
        import io
        stream = io.BytesIO(self.run("cat-file", "--batch", data=query)[1])
        notes = list(local["annotations"])
        positions = {"notes/"+_name(n["id"]):i for i,n in enumerate(notes)}
        for name, header, size in zip(changed, info, sizes):
            if stream.readline() != header+b"\n":
                raise SyncError("Git 批注对象与清单不一致。",422)
            record = json.loads(stream.read(size))
            i = positions[name]
            if (stream.read(1)!=b"\n" or not isinstance(record,dict)
                    or record.get("id")!=notes[i]["id"]):
                raise SyncError("Git 批注标识与清单不一致。",422)
            notes[i] = record
        return validate(dict(local, annotations=notes))

    def snapshot(self, commit, directory):
        """Read bounded annotation records directly from Git, staging only binary data and indexes."""
        from note_sync_snapshot import load_tree

        records = {}
        self.materialize(commit, directory, records=records)
        return load_tree(directory, records=records)

    def materialize(self, commit, directory, *, records=None):
        from note_sync_snapshot import JSON_LIMIT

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
            if self.progress:
                self.progress("archive")
            self.run("archive", "--format=tar", commit, out=archive)
            archive.seek(0)
            expected = {name: size for name, _, size in entries}
            copied = 0
            budget = JSON_LIMIT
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
                    if records is not None and member.name.startswith("notes/"):
                        budget -= member.size
                        if budget < 0 or not re.fullmatch(r"notes/[0-9a-f]{64}\.json", member.name):
                            raise SyncError("远端批注记录过大或文件名无效。", 422)
                        with tar.extractfile(member) as source:
                            records[member.name] = source.read()
                        copied += member.size
                        if self.progress:
                            self.progress("extract", bytes=copied, total=total)
                        continue
                    path = target.joinpath(*PurePosixPath(member.name).parts)
                    path.parent.mkdir(parents=True, exist_ok=True)
                    with path.open("xb") as stream, tar.extractfile(member) as source:
                        if self.progress:
                            while chunk := source.read(512 * 1024):
                                copied += stream.write(chunk)
                                self.progress("extract", bytes=copied, total=total)
                        else:
                            shutil.copyfileobj(source, stream)
            if expected:
                raise SyncError("远端快照文件缺失。", 422)
        return target

    def branch_tips(self):
        """Keep the two main refs distinct, even when they have the same tip."""
        refs = {}
        for line in (
            self.run("for-each-ref", "--format=%(objectname) %(refname)", "refs/heads", "refs/remotes/peer")[1]
            .decode()
            .splitlines()
        ):
            tip, ref = line.split(" ", 1)
            short = ref.split("/", 3)[3] if ref.startswith("refs/remotes/peer/") else ref[len("refs/heads/") :]
            if short == "main":
                short = ref
            if short not in refs.setdefault(tip, []):
                refs[tip].append(short)
        return refs

    def history(self, limit=80):
        refs = self.branch_tips()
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
