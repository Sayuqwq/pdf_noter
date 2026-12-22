"""Bounded, content-free desktop interaction and heartbeat diagnostics."""
from collections import OrderedDict, deque
import json
import math
import re
from pathlib import Path
import threading
import time

ACTIONS = frozenset("pan zoom scroll select edit drag resize nudge create delete navigate save undo redo tool tab open batch idle".split())
TARGETS = frozenset("source card image link region ink pdf toolbar tab editor".split())
KINDS = frozenset({"action", "beat", "gap", "resume", "visibility", "longtask", "slowFrame", "slowInput", "frameWait", "unroutedPan", "resource", "pan", "drops"})
LIMIT = 1024 * 1024


class InteractionDiagnostics:
    def __init__(self, root, worker_state=None, window_probe=None, desktop_probe=None):
        self.worker_state = worker_state
        self.window_probe = window_probe
        self.directory = Path(root) / "diagnostics"
        self.queue = deque(maxlen=512)
        self.lock = threading.Lock()
        self.closed = threading.Event()
        self.desktop_requested = threading.Event()
        self.desktop_thread = None
        if desktop_probe:
            self.desktop_thread = threading.Thread(target=self._sample_desktop, args=(desktop_probe,),
                                                   name="desktop-composition-probe", daemon=True)
            self.desktop_thread.start()
        self.drops = 0
        self.streams = OrderedDict()
        self.writer = threading.Thread(target=self._run, name="interaction-diagnostics", daemon=True)
        self.writer.start()

    def submit(self, rows, stream=None, seq=None):
        if stream is not None or seq is not None:
            if not isinstance(stream, str) or not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", stream):
                return False
            if type(seq) is not int or not 1 <= seq < 2**53:
                return False
        if not isinstance(rows, list) or len(rows) > 64:
            return False
        cleaned = []
        for row in rows:
            if not isinstance(row, dict) or not isinstance(row.get("k"), str) or row["k"] not in KINDS:
                return False
            item = {"s": "ui", "k": row["k"]}
            if row.get("panel") in ("releases", "aiVersions", "home", "restore", "recent"):
                item["panel"] = row["panel"]
            if row["k"] == "frameWait" and type(row.get("ticks")) is int and 0 <= row["ticks"] <= 172800:
                item["ticks"] = row["ticks"]
            document = row.get("d")
            if isinstance(document, str) and len(document) == 12 and all(c in "0123456789abcdef" for c in document):
                item["d"] = document
            for name, options in (("a", ACTIONS), ("t", TARGETS)):
                if isinstance(row.get(name), str) and row[name] in options:
                    item[name] = row[name]
            for name, maximum in (("at", 10**14), ("ms", 86400000), ("p", 1000000),
                                  ("z", 2000), ("n", 1000000), ("bg", 1)):
                value = row.get(name)
                if type(value) in (int, float) and 0 <= value <= maximum and math.isfinite(value):
                    item[name] = round(value)
            if row["k"] in ("pan", "slowFrame", "slowInput", "unroutedPan", "resource"):
                fields = {
                    "pan": ("g", "moves", "inputTravel", "demand", "travel", "scrolls", "frames", "inputGap", "inputLag", "inputAge", "frameGap"),
                    "slowFrame": ("blocking", "layout", "script", "forcedLayout", "beforeRender", "renderToPaint", "paintToPresent"),
                    "slowInput": ("wait", "handler", "afterHandler", "handlerToPaint", "paintToPresent"),
                    "unroutedPan": ("moves", "inputTravel"),
                    "resource": ("wait",),
                }[row["k"]]
                for key in fields:
                    value = row.get(key)
                    if type(value) in (int, float) and 0 <= value <= 86400000 and math.isfinite(value):
                        item[key] = round(value)
                if row["k"] == "pan" and row.get("phase") in ("held", "release", "cancel"):
                    item["phase"] = row["phase"]
                    if row.get("reason") in ("cancel", "blur", "resize", "pointercancel", "lostpointercapture", "hidden", "escape"):
                        item["reason"] = row["reason"]
                if row["k"] == "resource" and row.get("op") in ("tile", "text", "layout", "view", "draft", "annotations"):
                    item["op"] = row["op"]
                if row["k"] == "slowFrame":
                    if type(row.get("hasInput")) is int and row["hasInput"] in (0, 1):
                        item["hasInput"] = row["hasInput"]
                    for key, pattern in (("module", r"[a-z][a-z0-9-]{0,48}\.js"), ("fn", r"[A-Za-z_$][A-Za-z0-9_.$]{0,47}")):
                        if isinstance(row.get(key), str) and re.fullmatch(pattern, row[key]):
                            item[key] = row[key]
                if row["k"] == "slowInput" and row.get("op") in ("pointerdown", "pointerup", "click", "keydown", "wheel"):
                    item["op"] = row["op"]
                if row["k"] == "unroutedPan" and type(row.get("chord")) is int and row["chord"] in (0, 1):
                    item["chord"] = row["chord"]
            cleaned.append(item)
        with self.lock:
            if stream is not None:
                if seq <= self.streams.get(stream, 0):
                    return True
                self.streams[stream] = seq
                self.streams.move_to_end(stream)
                if len(self.streams) > 16:
                    self.streams.popitem(last=False)
            self.drops += max(0, len(self.queue) + len(cleaned) - self.queue.maxlen)
            self.queue.extend(cleaned)
        return True

    def save_result(self, document_id, role, revision, status, count):
        item = {"s": "service", "k": "save", "at": round(time.time()*1000),
                "client": role if role in ("desktop", "automation") else "script",
                "d": document_id[:12], "base": revision if type(revision) is int and 0 <= revision < 2**53 else None,
                "status": status, "n": count}
        with self.lock:
            if len(self.queue) == self.queue.maxlen:
                self.drops += 1
            self.queue.append(item)

    def _append(self, rows):
        if not rows:
            return
        self.directory.mkdir(parents=True, exist_ok=True)
        current = self.directory / "interaction.jsonl"
        old = self.directory / "interaction.previous.jsonl"
        data = b"".join((json.dumps(row, separators=(",", ":")) + "\n").encode("ascii") for row in rows)
        if current.exists() and current.stat().st_size + len(data) > LIMIT:
            current.replace(old)
        with current.open("ab") as stream:
            stream.write(data)

    def _sample_desktop(self, probe):
        # A slow DWM call must not hold the independent window/service heartbeat.
        while True:
            self.desktop_requested.wait()
            self.desktop_requested.clear()
            if self.closed.is_set():
                return
            start = time.monotonic()
            at = round(time.time()*1000)
            try:
                sample = probe()
            except OSError:
                sample = None
            if self.closed.is_set():
                return
            if sample:
                with self.lock:
                    if len(self.queue) == self.queue.maxlen:
                        self.drops += 1
                    self.queue.append({"s":"desktop", "k":"composition", "at":at,
                                       "queryMs":round((time.monotonic()-start)*1000), **sample})

    def _run(self):
        last_tick = time.monotonic()
        last_beat = last_tick - 5
        while True:
            now = time.monotonic()
            at = round(time.time() * 1000)
            with self.lock:
                rows = list(self.queue)
                self.queue.clear()
                drops, self.drops = self.drops, 0
            if self.worker_state:
                worker = self.worker_state(now)
                if worker:
                    rows.append({"s": "service", "k": "worker", "at": at, **worker})
            if self.window_probe:
                try:
                    window = self.window_probe(now)
                    if window:
                        rows.append({"s": "window", "at": at, **window})
                        if self.desktop_thread and not window.get("bg"):
                            self.desktop_requested.set()
                except OSError:
                    pass
            if now - last_beat >= 5:
                rows.append({"s": "service", "k": "beat", "v": 2, "at": at})
                last_beat = now
            if now - last_tick > 1.25:
                rows.append({"s": "service", "k": "gap", "at": at, "ms": round((now-last_tick-1)*1000)})
            if drops:
                rows.append({"s":"service", "k":"drops", "at":at, "n":drops})
            try:
                self._append(rows)
            except OSError:
                pass
            if self.closed.is_set():
                break
            last_tick = now
            self.closed.wait(1)

    def close(self):
        self.closed.set()
        self.desktop_requested.set()
        self.writer.join(timeout=.4)
