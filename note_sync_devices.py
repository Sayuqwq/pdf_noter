"""Token-scoped roster cache and single-object attribution. No changes to PDF sidecars."""

import hashlib
import json
import sqlite3
from uuid import UUID

from note_sync_git import SyncError, origin
from note_sync_store import encode


def _scope(url, token):
    # Device 001 on a replacement service/token is not necessarily the old 001.
    return hashlib.sha256(encode([origin(url), token]).encode()).hexdigest()


def _validate(data, this_device):
    def invalid():
        raise SyncError("互联服务返回的设备列表无效。", 502)

    if not isinstance(data, dict) or not isinstance(data.get("devices"), list):
        invalid()
    roster = {}
    numbers = set()
    for row in data["devices"]:
        if not isinstance(row, dict):
            invalid()
        key, name = row.get("deviceId"), row.get("alias")
        number, first, last = row.get("number"), row.get("joinedAt"), row.get("lastSeenAt")
        if (not isinstance(key, str) or len(key) != 36 or key in roster or
                not isinstance(name, str) or not name.strip() or len(name) > 80 or
                type(number) is not int or number <= 0 or number > 2**53-1 or number in numbers or
                type(first) is not int or type(last) is not int or not 0 < first <= last < 8640000000000000):
            invalid()
        try:
            if str(UUID(key)) != key:
                invalid()
        except ValueError:
            invalid()
        numbers.add(number)
        roster[key] = dict(number=number, alias=name, joinedAt=first, lastSeenAt=last)
    if this_device not in roster:
        invalid()
    return roster


def register(store, remote, *, required=False):
    config = store.config()
    if not config["experimental"]:
        raise SyncError("请先启用互联。", 409)
    key = config["deviceId"]
    try:
        roster = _validate(remote.devices(key, config["deviceName"]), key)
    except SyncError as exc:
        # The original service has no registration endpoint. Its note operations still work.
        if exc.status in (404, 405):
            if required:
                raise SyncError("此互联服务尚未支持设备编号，请先升级服务端。", 409) from exc
            return []
        raise
    scope = _scope(remote.url, remote.token)
    with store.connect() as db:
        db.execute("BEGIN IMMEDIATE")
        previous = db.execute("SELECT roster FROM device_lists WHERE scope=?", (scope,)).fetchone()
        if previous:
            saved = json.loads(previous[0])
            if saved.get(key, {}).get("lastSeenAt", 0) > roster[key]["lastSeenAt"]:
                roster = saved
        db.execute("INSERT OR REPLACE INTO device_lists VALUES(?,?)", (scope, encode(roster)))
    return _public(roster, key)


def _cached(store, url, token=None):
    if token is None:
        token = url and store.token(url)
    if not token:
        return {}
    row = store.one("SELECT roster FROM device_lists WHERE scope=?", (_scope(url, token),))
    return json.loads(row["roster"]) if row else {}


def history_numbers(store, url, token, history):
    """Annotate the response only. Even devices with no visible commits have a column."""
    roster = _cached(store, url, token) if history else {}
    for commit in history:
        commit["deviceNumber"] = roster.get(commit.get("deviceId"), {}).get("number")
        # A single commit may be the tip of several devices, regardless of its author.
        numbers = {}
        for ref in commit.get("refs", ()):
            if ref.startswith("devices/"):
                entry = roster.get(ref[len("devices/"):])
                if entry:
                    numbers[ref] = entry["number"]
        if numbers:
            commit["refNumbers"] = numbers
    return sorted(entry["number"] for entry in roster.values())


def _public(roster, key):
    return [dict(row, self=(device == key)) for device, row in
            sorted(roster.items(), key=lambda item:item[1]["number"])]


def devices(client, refresh):
    config = client.store.config()
    if not config["experimental"]:
        raise SyncError("请先启用互联。", 409)
    url = config["url"]
    if refresh:
        with client.connection(url) as remote:
            return {"devices": register(client.store, remote, required=True)}
    return {"devices": _public(_cached(client.store, url), config["deviceId"])}


def remember_edits(store, doc, changes, saved):
    """Index only explicit local edits. A pull must never reattribute unchanged siblings."""
    if not changes:
        return
    try:
        with store.connect() as db:
            db.execute("PRAGMA busy_timeout=100")
            device = json.loads(db.execute("SELECT value FROM config WHERE id=1").fetchone()[0])["deviceId"]
            db.executemany("INSERT OR REPLACE INTO object_edits VALUES(?,?,?,?,?)",
                           [(doc, key, stamp, saved, device) for key, stamp in changes if stamp is not None])
            db.executemany("DELETE FROM object_edits WHERE doc=? AND object_id=?",
                           [(doc, key) for key, stamp in changes if stamp is None])
    except (sqlite3.Error, OSError):
        # The sidecar has already committed. An optional lookup must not invalidate that save.
        pass


def object_detail(client, doc, body):
    key, stamp, dirty = body.get("id"), body.get("stamp", ""), body.get("dirty", False)
    if (not isinstance(key, str) or not 0 < len(key) <= 256 or not isinstance(stamp, str)
            or len(stamp) > 128 or type(dirty) is not bool):
        raise SyncError("对象标识或修改时间无效。")
    store = client.store
    config = store.config()
    binding = client._row(doc)
    url = binding["effective"] if binding else config["url"]
    roster = _cached(store, url)
    local = config["deviceId"]
    author, alias, modified, source = "", "", stamp, "unknown"
    if dirty:
        author, source = local, "editing"
    else:
        edit = store.one("SELECT * FROM object_edits WHERE doc=? AND object_id=?", (doc, key))
        if edit and edit["stamp"] == stamp:
            author, modified, source = edit["device"], stamp or edit["saved"], "local"
        # Use the applied version, never the merely fetched remote tip. git log
        # follows a path through merges and does not use the last pusher of the PDF.
        if binding and binding["base"]:
            record = client.repo(binding["ctx"]).object_author(binding["base"], key)
            if record and record["stamp"] == stamp:
                author, alias = record["device"], record["alias"]
                modified, source = stamp or record["date"], "git" if stamp else "commit"
    entry = roster.get(author, {})
    return {"number":entry.get("number"), "alias":entry.get("alias") or
            (config["deviceName"] if author == local else alias), "self": author == local,
            "modifiedAt":modified, "source":source}
