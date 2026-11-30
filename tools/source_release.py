"""Corresponding application source for a public build. Only reviewed files enter the archive."""
import hashlib
import json
from pathlib import Path, PurePosixPath
import tempfile
import zipfile


ROOT = Path(__file__).resolve().parents[1]
ALLOWLIST = "packaging/public/source-files.txt"


def public_bytes(relative, data, catalog_hashes=()):
    # Runtime resources and their editable source must use exactly the same display names.
    if relative == "web/version-history.js" or relative.startswith("web/locales/") and relative.endswith(".json"):
        for old, new in [(b"CODESYS", b"Example"), (b"TLPI", b"A"), (b"confidential", b"B")]:
            data = data.replace(old, new)
        if relative.startswith("web/locales/"):
            for old, new in catalog_hashes:
                data = data.replace(old, new)
    return data


def public_catalog_hashes(root):
    catalog = "web/locales/zh-CN.json"
    if not (root / catalog).is_file():
        return []
    changes = {}
    for item in json.loads((root / catalog).read_bytes())["entries"].values():
        source = item["source"].encode("utf-8")
        public = public_bytes(catalog, source)
        if public != source:
            changes[item["hash"].encode("ascii")] = hashlib.sha256(public).hexdigest().encode("ascii")
    return changes.items()


def sources(root):
    root = root.resolve()
    hashes = public_catalog_hashes(root)
    names = (root / ALLOWLIST).read_text(encoding="utf-8").splitlines()
    if not names or len(names) != len(set(names)):
        raise ValueError("Invalid public source file list.")
    for name in sorted(names):
        path = PurePosixPath(name)
        if (path.is_absolute() or ":" in name or "\\" in name or ".." in path.parts
                or any(part.startswith(".") for part in path.parts)
                or name != path.as_posix() or not path.parts
                or path.parts[0] in {"artifacts", "releases", "data", "dist", "build", "node_modules"}
                or path.suffix.lower() in {".pdf", ".zip", ".db", ".sqlite", ".sqlite3", ".log",
                                          ".pfx", ".p12", ".pem", ".key", ".exe", ".dll", ".map"}):
            raise ValueError("Unexpected source path: " + name)
        src = root.joinpath(*path.parts)
        src.resolve().relative_to(root)
        if name in ("README.md", "SOURCE.md"):
            src = root / "packaging/public" / name
        yield name, public_bytes(name, src.read_bytes(), hashes)


def fingerprint(entries):
    hashes = {name: hashlib.sha256(data).hexdigest() for name, data in entries}
    return hashlib.sha256(json.dumps(hashes, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def write_source_archive(root, release, out, version, expected):
    entries = list(sources(root))
    if fingerprint(entries) != expected:
        raise ValueError("Corresponding source differs from the built release. Rebuild before publishing.")
    web = {name: data for name, data in entries if name.startswith("web/")}
    runtime = release / "_internal" / "web"
    paths = {"web/" + p.relative_to(runtime).as_posix(): p for p in runtime.rglob("*") if p.is_file()}
    if set(paths) != set(web) or any(p.read_bytes() != web[name] for name, p in paths.items()):
        raise ValueError("Published web resources do not match their editable source.")
    target = out / ("PDFNoter-" + version + "-source.zip")
    with tempfile.TemporaryDirectory(dir=str(out)) as tmp:
        archive = Path(tmp) / target.name
        with zipfile.ZipFile(str(archive), "w", zipfile.ZIP_DEFLATED) as bundle:
            for name, data in entries:
                entry = zipfile.ZipInfo("PDFNoter-" + version + "/" + name, (1980, 1, 1, 0, 0, 0))
                entry.compress_type = zipfile.ZIP_DEFLATED
                bundle.writestr(entry, data)
        archive.replace(target)
    return target
