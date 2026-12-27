"""Check a signed channel off the reader thread and stage complete immutable slots."""
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import threading
import time
import urllib.error
from datetime import date

from agent_setup import installation_root, write_json
from ocr_component import OcrComponent
from pdf_backend import ApiError
from release_channel import (GithubSource, KEY_FILE, encode, file_digest, group, parse_index,
                             unpack_channel, unpack_pack)


class ReleaseUpdates:
    platform = "windows-x86_64"
    preference_file = "release-channel.json"
    def __init__(self, data, desktop=False, root=None, active=None, source=None, key=None):
        self.root = Path(root or installation_root())
        self.active = Path(active or (Path(sys.executable).parent if getattr(sys, "frozen", False) else self.root))
        self.file = Path(data) / self.preference_file
        self.cache = Path(data) / "update-downloads"
        self.key = key or json.loads(KEY_FILE.read_text(encoding="utf-8"))
        self.source = source or GithubSource()
        self.stop = threading.Event()
        self.lock = threading.RLock()
        self.phase, self.error, self.detail = "idle", "", ""
        self.progress = None
        self.started = False
        manifest = self.active / "release-manifest.json"
        if manifest.is_file() and (active or getattr(sys, "frozen", False)):
            installed = json.loads(manifest.read_bytes())
            self.current, self.sequence = installed["version"], installed.get("publicSequence", 0)
            identity = installed
            history = self.active / "_internal/web/version-history.js"
            if "languageUpdate" not in installed and history.is_file():
                from tools.release_milestones import release_identity
                identity = release_identity(history.read_text(encoding="utf-8"), self.current)
        else:
            from tools.release_milestones import release_identity, release_markers
            history = (Path(__file__).resolve().parent / "web/version-history.js").read_text(encoding="utf-8")
            rows = release_markers(history)
            self.current = next(iter(rows))
            self.sequence = sum("pushed" in fields for fields in rows.values())
            identity = release_identity(history, self.current)
        self.language = identity.get("languageUpdate", 0)
        self.revision = identity.get("revision")
        self.channel = None
        try:
            self.prefs = json.loads(self.file.read_text(encoding="utf-8"))
            if not isinstance(self.prefs, dict):
                raise ValueError("Invalid update preferences")
        except (OSError, ValueError):
            self.prefs = {}
        if type(self.prefs.get("checked")) not in (int, float):
            self.prefs.pop("checked", None)
        if self.prefs.get("signed"):
            try:
                self.channel = unpack_channel(self.prefs["signed"], self.key, self.platform)
            except (ValueError, TypeError, AttributeError, KeyError):
                # Discard untrusted channel data but preserve the user's opt-out.
                self.prefs.pop("signed", None)
                self.prefs.pop("etag", None)
        self.worker = None
        self.timer = None
        if desktop:
            self.timer = threading.Thread(target=self._schedule, name="release-clock", daemon=True)
            self.timer.start()

    def _schedule(self):
        while not self.stop.is_set():
            with self.lock:
                if self.prefs.get("automatic", True) and time.time()-self.prefs.get("checked", 0) >= 86400:
                    self._start("checking", self._check)
            self.stop.wait(60)

    def close(self):
        self.stop.set()

    def _save(self, **changes):
        with self.lock:
            updated = dict(self.prefs, **changes)
            write_json(self.file, updated)
            self.prefs = updated

    def _start(self, phase, work):
        if self.worker and self.worker.is_alive():
            return
        self.phase, self.error, self.detail = phase, "", ""
        self.progress = None
        def run():
            try:
                work()
            except Exception as exc:
                with self.lock:
                    self.error = str(exc)[:400]
            finally:
                with self.lock:
                    self.phase = "idle"
                    self.progress = None
        self.worker = threading.Thread(target=run, name="release-"+phase, daemon=True)
        self.worker.start()

    def _check(self):
        # Record even an offline attempt; a manual check can retry immediately.
        self._save(checked=time.time())
        try:
            raw, etag = self.source.channel(self.prefs.get("etag", "") if self.channel else "")
        except urllib.error.HTTPError as exc:
            if exc.code == 404 and not self.channel:
                self.detail = "尚未发布公开稳定版本。"
                return
            raise
        if raw is None:
            return
        channel = unpack_channel(raw, self.key, self.platform)
        with self.lock:
            prior = self.channel
            if prior and prior != channel:
                next_version = tuple(map(int, channel["version"].split(".")))
                prior_version = tuple(map(int, prior["version"].split(".")))
                next_lang, prior_lang = channel.get("languageUpdate", 0), prior.get("languageUpdate", 0)
                new_app = channel["sequence"] > prior["sequence"] and next_version > prior_version
                new_language = (channel["sequence"] == prior["sequence"] and next_version == prior_version
                                and next_lang > prior_lang and
                                ("revision" not in prior or channel.get("revision") == prior["revision"]))
                if not (new_app or new_language) or next_lang < prior_lang:
                    raise ValueError("同一公开版本的清单发生变化或版本倒退。")
            self._save(signed=raw.decode("utf-8"), etag=etag[:512])
            self.channel = channel

    def _pending(self):
        if not self.channel:
            return False
        try:
            state = (self.root/".pdfnoter-updates/state").read_text(encoding="ascii").splitlines()
            # Bind the ready indication to the exact signed release we staged.
            expected = self.channel["index"]["sha256"]
            staged_index = self.prefs.get("stagedIndex", expected if "languageUpdate" not in self.channel else None)
            return bool(state[1] and state[1] == self.prefs.get("staged") and
                        staged_index == expected and
                        state[1].startswith(self.channel["version"]+"-"))
        except (OSError, IndexError):
            return False

    def status(self):
        with self.lock:
            latest = self.channel or {}
            remote = tuple(map(int, latest["version"].split("."))) if latest else ()
            local = tuple(map(int, self.current.split(".")))
            behind = max(0, latest["sequence"]-self.sequence) if remote > local else 0
            language_behind = max(0, latest.get("languageUpdate", 0)-self.language) if (
                behind or (remote == local and latest["sequence"] >= self.sequence and
                           (not self.revision or latest.get("revision", self.revision) == self.revision))) else 0
            return {"automatic":self.prefs.get("automatic",True), "checked":self.prefs.get("checked"),
                    "currentVersion":self.current, "currentRevision":self.revision, "currentLanguage":self.language,
                    "revision":latest.get("revision"), "languageUpdate":latest.get("languageUpdate"),
                    "version":latest.get("version"), "publishedSequence":latest.get("sequence"),
                    "behind":behind, "languageBehind":language_behind, "available":bool(behind or language_behind),
                    "phase":self.phase, "detail":self.detail, "progress":self.progress,
                    "error":self.error, "ready":self._pending()}

    def command(self, action, body):
        with self.lock:
            if action == "startup" and not body:
                today = date.fromtimestamp(time.time()).isoformat()
                first = not self.started and self.prefs.get("startupDay") != today
                if first:
                    self._save(startupDay=today)
                self.started = True
                notify = first and self.prefs.get("automatic", True)
                if notify and date.fromtimestamp(self.prefs.get("checked", 0)).isoformat() != today:
                    self._start("checking", self._check)
                return dict(self.status(), startupNoticeDay=today if notify else None)
            if action == "automatic" and set(body) == {"enabled"} and type(body["enabled"]) is bool:
                self._save(automatic=body["enabled"])
                if body["enabled"] and time.time()-self.prefs.get("checked",0) >= 86400:
                    self._start("checking", self._check)
            elif action == "check" and not body:
                self._start("checking", self._check)
            elif action == "download" and not body and self.status()["available"]:
                if not self._pending():
                    self._start("downloading", self._download)
            elif action != "status" or body:
                raise ApiError("无效的更新操作或没有可用更新。")
            return self.status()

    def _download(self):
        from tools.stage_update import stage
        if not (self.root/".pdfnoter-updates/hosts-installed").is_file():
            raise ValueError("请从完整便携目录启动页笺，再安装更新。")
        channel = self.channel
        def report(phase, detail=None, **metrics):
            with self.lock:
                if detail is not None:
                    self.detail = detail
                self.progress = dict(stage=phase, updatedAt=round(time.time()*1000), **metrics)
        def download(record):
            report("prepare", record["name"])
            return self.source.download(self.cache, channel["version"], record, self.stop, progress=report)
        index = parse_index(download(channel["index"]).read_bytes(), channel)
        manifest = index["manifest"]
        queue = self.root / ".pdfnoter-updates"
        with tempfile.TemporaryDirectory(dir=str(queue), prefix="download-") as work:
            work = Path(work)
            for kind, pack in index["packs"].items():
                if self.stop.is_set():
                    raise OSError("下次打开时可继续下载。")
                report("verify", pack["name"])
                expected = {n:h for n,h in manifest["files"].items() if group(n)==kind}
                if all((self.active/n).is_file() and file_digest(self.active/n)==h for n,h in expected.items()):
                    report("reuse")
                    for name in expected:
                        target = work / name
                        target.parent.mkdir(parents=True, exist_ok=True)
                        try:
                            os.link(self.active/name, target)
                        except OSError:
                            shutil.copyfile(self.active/name, target)
                else:
                    archive = download(pack)
                    report("extract")
                    unpack_pack(archive, work, expected)
            (work/"release-manifest.json").write_bytes(encode(manifest))
            pin = manifest["optionalOcr"]["manifestSHA256"]
            if (work/"_internal/packaging/ocr-component.sha256").read_text(encoding="ascii").strip() != pin:
                raise ValueError("程序和 OCR 组件指纹不一致。")
            ocr = OcrComponent(self.root/"ocr", pin=pin)
            report("verify", "OCR")
            try:
                ocr.verify()
            except (ApiError, OSError, ValueError):
                archive = download(index["ocr"])
                report("extract")
                ocr.install(archive)
            if self.stop.is_set():
                raise OSError("更新已暂停。")
            report("stage", "")
            key = stage(work, self.root, immutable=True)
            self._save(staged=key, stagedIndex=channel["index"]["sha256"])
        # Retain incomplete transfers for retry. Completed artifacts now live in
        # the verified active/pending slots and need no second copy in the cache.
        for desc in [channel["index"], index["ocr"], *index["packs"].values()]:
            (self.cache/desc["sha256"]).unlink(missing_ok=True)
        with self.lock:
            self.progress = None
            self.detail = "就绪，下次启动时更新。"
