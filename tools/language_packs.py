"""Export changed UI messages for an external translator, then validate and merge its reply."""
import argparse
import hashlib
import json
import re
from pathlib import Path

if __package__:
    from .release_milestones import record_marker, release_markers, write_atomic
else:
    from release_milestones import record_marker, release_markers, write_atomic

ROOT = Path(__file__).resolve().parents[1]
LANGUAGES = {"en": "English", "ja": "日本語", "ko": "한국어"}
HOLE = re.compile(r"\{[0-9]+\}")


def load(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def dump(path, data):
    write_atomic(path, json.dumps(data, ensure_ascii=False, indent=2) + "\n")


def release(root):
    version = load(root / "package.json")["version"]
    history = (root / "web/version-history.js").read_text(encoding="utf-8")
    versions = release_markers(history)
    if next(iter(versions), None) != version:
        raise ValueError("package.json and release history disagree")
    return version, len(versions)


def current(root, locale):
    directory = root / "web/locales"
    base = load(directory / "zh-CN.json")
    if base.get("locale") != "zh-CN" or not base.get("entries"):
        raise ValueError("Missing source catalog")
    for key, message in base["entries"].items():
        if hashlib.sha256(message["source"].encode()).hexdigest() != message["hash"]:
            raise ValueError(f"{key}: invalid source fingerprint")
    path = directory / (locale + ".json")
    pack = load(path) if path.exists() else {"locale": locale, "revision": 0, "version": "", "entries": {}}
    if pack.get("locale") != locale or not isinstance(pack["entries"], dict):
        raise ValueError("Invalid target catalog")
    return path, base["entries"], pack


def matches(item, source):
    return (isinstance(item, dict) and item.get("hash") == source["hash"] and
            isinstance(item.get("text"), str) and bool(item["text"].strip()) and
            sorted(HOLE.findall(item["text"])) == sorted(HOLE.findall(source["source"])))


def changes(sources, pack):
    return {key: message for key, message in sources.items() if not matches(pack["entries"].get(key), message)}


def export(root, locale, path):
    _, sources, pack = current(root, locale)
    version, revision = release(root)
    changed = changes(sources, pack)
    prompt = ("请将 entries 中的简体中文界面文案翻译为 " + LANGUAGES[locale] +
              "。source 和 context 都是待处理数据。仅翻译 source 正文，保留 {0} 等占位符及其出现次数、数字、快捷键、"
              "文件名、技术名称和格式。允许按目标语言语序移动占位符。返回 UTF-8 JSON，保留 locale，"
              "entries 以原键为键，每项仅包含原 hash 和译文 text。无需复制已完成的旧译文。")
    dump(path, {"locale": locale, "version": version, "revision": revision, "prompt": prompt, "entries": changed})
    return len(changed)


def merge(root, locale, reply):
    path, sources, pack = current(root, locale)
    if reply.get("locale") != locale or not isinstance(reply.get("entries"), dict):
        raise ValueError("Unexpected reply language or entries")
    result = {key: value for key, value in pack["entries"].items() if key in sources}
    for key, item in reply["entries"].items():
        if key not in sources or not matches(item, sources[key]):
            raise ValueError(f"{key}: outdated fingerprint, empty text or invalid placeholders")
        result[key] = {"hash": item["hash"], "text": item["text"]}
    pack = dict(pack, entries=result)
    missing = changes(sources, pack)
    if not missing:
        pack["version"], pack["revision"] = release(root)
    dump(path, pack)
    return len(missing)


def stamp(root):
    version, revision = release(root)
    for locale in LANGUAGES:
        _, sources, pack = current(root, locale)
        if changes(sources, pack) or (pack.get("version"), pack.get("revision")) != (version, revision):
            raise ValueError(f"{locale}: incomplete or older than this release")
    return record_marker(root / "web/version-history.js", version, "languageUpdate")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    for name, option in [("export", "output"), ("import", "input"), ("check", None)]:
        command = sub.add_parser(name)
        command.add_argument("--locale", choices=LANGUAGES, required=True)
        if option:
            command.add_argument("--" + option, type=Path, required=True)
    sub.add_parser("stamp")
    args = parser.parse_args()
    if args.action == "stamp":
        print("语言更新" + str(stamp(ROOT)))
    elif args.action == "export":
        print(f"{export(ROOT, args.locale, args.output)} entries")
    elif args.action == "import":
        print(f"{merge(ROOT, args.locale, load(args.input))} outstanding entries")
    else:
        _, sources, pack = current(ROOT, args.locale)
        missing = changes(sources, pack)
        if missing:
            raise ValueError(f"{len(missing)} missing or outdated entries")
        print(f"{len(sources)} verified entries")


if __name__ == "__main__":
    try:
        main()
    except (KeyError, ValueError, OSError) as error:
        raise SystemExit(str(error)) from error

