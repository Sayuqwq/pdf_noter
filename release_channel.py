"""Signed public Windows release channel. All network locations derive from one repo."""
import base64
import hashlib
import hmac
import json
import os
from pathlib import Path, PurePosixPath, PureWindowsPath
import re
import time
import urllib.error
import urllib.request
from urllib.parse import urlsplit
import zipfile


REPOSITORY = "https://github.com/Sayuqwq/pdf_noter"
CHANNEL_URL = REPOSITORY + "/releases/latest/download/channel.json"
VERSION = re.compile(r"(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}\Z")
HASH = re.compile(r"[0-9a-f]{64}\Z")
PACKS = ("reader", "interface", "runtime", "chromium", "notices")
KEY_FILE = Path(__file__).resolve().parent / "packaging/release-key.json"


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def unpack_channel(envelope, public_key, platform="windows-x86_64"):
    envelope = json.loads(envelope)
    raw = base64.b64decode(envelope["payload"], validate=True)
    signature = base64.b64decode(envelope["signature"], validate=True)
    modulus = base64.b64decode(public_key["modulus"], validate=True)
    # RSASSA-PKCS1-v1_5 / SHA-256. Compare the complete, fixed-size encoded block.
    if public_key.get("algorithm") != "RS256" or len(modulus) != 384 or len(signature) != len(modulus):
        raise ValueError("版本签名格式无效。")
    n, sig = int.from_bytes(modulus, "big"), int.from_bytes(signature, "big")
    if sig >= n:
        raise ValueError("版本签名无效。")
    digest_info = bytes.fromhex("3031300d060960864801650304020105000420") + hashlib.sha256(raw).digest()
    expected = b"\x00\x01" + b"\xff" * (len(modulus)-len(digest_info)-3) + b"\x00" + digest_info
    if not hmac.compare_digest(pow(sig, 65537, n).to_bytes(len(modulus), "big"), expected):
        raise ValueError("版本清单签名校验失败。")
    data = json.loads(raw)
    if data.get("platform", "windows-x86_64") != platform:
        raise ValueError("更新清单与当前系统不匹配。")
    if (data.get("format") != 1 or not VERSION.fullmatch(data["version"]) or
            type(data.get("sequence")) is not int or data["sequence"] < 1):
        raise ValueError("无效的公开发行序号。")
    for key, minimum in (("revision", 1), ("languageUpdate", 0)):
        if key in data and (type(data[key]) is not int or data[key] < minimum):
            raise ValueError("无效的发行版本标记。")
    asset(data["index"], 4*1024**2)
    return data


def asset(record, maximum=2*1024**3):
    if (not isinstance(record, dict) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,126}", record["name"])
            or not HASH.fullmatch(record["sha256"]) or type(record["size"]) is not int
            or not 0 < record["size"] <= maximum):
        raise ValueError("无效的发行资源清单。")
    return record


def group(name):
    if name in ("PDFNoter.exe", "PDFNoterMCP.exe"):
        return "reader"
    if name.startswith("_internal/web/"):
        return "interface"
    for prefix, component in (("_internal/", "runtime"), ("browser/", "chromium"), ("licenses/", "notices")):
        if name.startswith(prefix):
            return component
    raise ValueError("发行清单包含非运行文件。")


def safe_name(name):
    parts = name.split("/")
    if (not name or "\\" in name or PurePosixPath(name).is_absolute() or
            any(p in ("", ".", "..") or p.endswith((" ", ".")) or PureWindowsPath(p).is_reserved()
                or re.search(r'[\x00-\x1f:*?"<>|]', p) for p in parts)):
        raise ValueError("无效的发行文件路径。")
    return name


def parse_index(raw, channel):
    index = json.loads(raw)
    m = index["manifest"]
    if (m.get("application") != "PDF Noter" or m.get("version") != channel["version"] or
            m.get("publicSequence") != channel["sequence"] or not isinstance(m.get("files"), dict)
            or any(k in channel and (type(m.get(k)) is not int or m[k] != channel[k])
                   for k in ("revision", "languageUpdate"))
            or len(m["files"]) > 25000):
        raise ValueError("发行包与版本清单不匹配。")
    files = m["files"]
    required = {"PDFNoter.exe", "PDFNoterMCP.exe", "browser/chrome.exe", "_internal/web/index.html",
                "_internal/native/close_guard.dll", "_internal/packaging/ocr-component.sha256"}
    if not required <= set(files) or len({f.casefold() for f in files}) != len(files):
        raise ValueError("发行文件清单不完整或有重名。")
    for name, sha in files.items():
        group(safe_name(name))
        if not HASH.fullmatch(sha):
            raise ValueError("无效的文件校验值。")
    if set(index["packs"]) != {group(f) for f in files}:
        raise ValueError("组件清单不完整。")
    for desc in index["packs"].values():
        asset(desc)
    asset(index["ocr"])
    if not HASH.fullmatch(m["optionalOcr"]["manifestSHA256"]):
        raise ValueError("缺少 OCR 组件指纹。")
    return index


class SecureRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urlsplit(newurl)
        if target.scheme != "https" or not (target.hostname == "github.com" or
                (target.hostname or "").endswith(".githubusercontent.com")):
            raise ValueError("更新资源的重定向地址无效。")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


class GithubSource:
    channel_url = CHANNEL_URL
    tag_prefix = "v"

    def __init__(self):
        self.opener = urllib.request.build_opener(SecureRedirect())

    def open(self, url, headers):
        req = urllib.request.Request(url, headers=dict(headers, **{"User-Agent": "PDFNoter-Updater/1"}))
        return self.opener.open(req, timeout=25)

    def channel(self, etag):
        try:
            with self.open(self.channel_url, {"If-None-Match":etag} if etag else {}) as response:
                raw = response.read(32769)
                if len(raw) > 32768:
                    raise ValueError("版本清单过大。")
                return raw, response.headers.get("ETag", "")
        except urllib.error.HTTPError as error:
            if error.code == 304:
                return None, etag
            raise

    def download(self, directory, version, record, stopped, progress=None):
        asset(record)
        directory.mkdir(parents=True, exist_ok=True)
        dest = directory / record["sha256"]
        if dest.is_file() and file_digest(dest) == record["sha256"]:
            return dest
        part = dest.with_suffix(".part")
        offset = part.stat().st_size if part.exists() else 0
        if offset > record["size"]:
            part.unlink()
            offset = 0
        if offset != record["size"]:
            url = REPOSITORY + "/releases/download/" + self.tag_prefix + version + "/" + record["name"]
            with self.open(url, {"Range":"bytes=%d-" % offset} if offset else {}) as response:
                if response.status == 206:
                    expected = "bytes %d-%d/%d" % (offset, record["size"]-1, record["size"])
                    if response.headers.get("Content-Range") != expected:
                        raise ValueError("更新下载的续传位置不匹配。")
                elif response.status == 200:
                    offset = 0
                else:
                    raise ValueError("更新下载响应无效。")
                with part.open("ab" if offset else "wb") as stream:
                    # The server may have ignored Range. Use the confirmed offset, never
                    # count previously cached bytes as throughput for this connection.
                    if progress:
                        from note_sync_progress import TransferRate
                        meter=TransferRate(progress,"download",record["size"],offset)
                    read = getattr(response, "read1", response.read)
                    while not stopped.is_set():
                        block = read(256*1024)
                        if not block:
                            break
                        if stream.tell()+len(block) > record["size"]:
                            raise ValueError("更新下载大小超出清单。")
                        stream.write(block)
                        if progress:
                            meter.advance(len(block))
        if stopped.is_set() or part.stat().st_size < record["size"]:
            raise OSError("下载中断，下次将从已收到的位置继续。")
        if progress:
            progress("verify", bytes=record["size"], total=record["size"])
        if file_digest(part) != record["sha256"]:
            part.unlink()
            raise ValueError("下载文件校验失败，请重试。")
        os.replace(part, dest)
        return dest


def file_digest(path):
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024*1024), b""):
            h.update(block)
    return h.hexdigest()


def unpack_pack(archive, target, expected):
    with zipfile.ZipFile(archive) as z:
        if len(z.infolist()) != len(expected) or set(z.namelist()) != set(expected):
            raise ValueError("更新组件文件列表不匹配。")
        if sum(e.file_size for e in z.infolist()) > 3*1024**3:
            raise ValueError("更新组件超过大小限制。")
        for name, sha in expected.items():
            path = target / safe_name(name)
            path.parent.mkdir(parents=True, exist_ok=True)
            with z.open(name) as src, path.open("xb") as out:
                import shutil
                shutil.copyfileobj(src, out, 1024*1024)
            if file_digest(path) != sha:
                raise ValueError("更新组件内容校验失败。")
