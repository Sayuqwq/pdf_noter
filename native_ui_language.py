"""Localize application-owned native UI using the same verified offline packs as the reader."""
from functools import lru_cache
from contextlib import closing
import hashlib
import json
from pathlib import Path
import sqlite3

_PACKS = Path(__file__).resolve().parent / "web" / "locales"
_current = "zh-CN"


def load_preference(data_dir):
    global _current
    _current = "zh-CN"
    try:
        uri = (Path(data_dir).resolve() / "library.sqlite3").as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True, timeout=0.1)) as db:
            row = db.execute("SELECT value FROM settings WHERE key='uiLanguage'").fetchone()
        if row and row[0] in ("en", "ja", "ko"):
            _current = row[0]
    except (OSError, sqlite3.Error):
        pass


@lru_cache(maxsize=3)
def _messages(locale):
    def entries(name):
        return json.loads((_PACKS / (name + ".json")).read_text(encoding="utf-8"))["entries"]
    try:
        source, target = entries("zh-CN"), entries(locale)
        return {item["source"]: target[key]["text"] for key, item in source.items()
                if key in target and target[key].get("text")
                and target[key].get("hash") == hashlib.sha256(item["source"].encode()).hexdigest()}
    except (OSError, ValueError, KeyError, TypeError):
        return {}


def ui_text(source, *args):
    text = _messages(_current).get(source, source) if _current != "zh-CN" else source
    if args:
        try:
            return text.format(*args)
        except (IndexError, KeyError, ValueError):
            return source.format(*args)
    return text
