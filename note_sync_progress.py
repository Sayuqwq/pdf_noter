"""Bounded progress snapshots shared by the detached Git worker and the reader."""

import re
from collections import deque
import sqlite3
import subprocess
import threading
import time

from note_sync_store import encode, sync_scratch


_PHASES = {
    b"Enumerating objects": "enumerate",
    b"Counting objects": "count",
    b"Compressing objects": "compress",
    b"Receiving objects": "receive",
    b"Writing objects": "send",
    b"Resolving deltas": "resolve",
    b"Checking objects": "check",
    b"Unpacking objects": "unpack",
    b"Updating files": "checkout",
}
_OBJECTS = re.compile(rb"(?:(?:\d{1,3})%\s*\((\d{1,12})/(\d{1,12})\)|(\d{1,12}))")
_SIZE = re.compile(rb"(\d{1,15}(?:\.\d{1,3})?)\s*(bytes?|[KMGT]iB)(/s)?\b")
_UNITS = {b"byte": 1, b"bytes": 1, b"KiB": 1024, b"MiB": 1024**2, b"GiB": 1024**3, b"TiB": 1024**4}


def git_event(line):
    """Only forward known numeric fields. Never publish Git output, URLs or headers."""
    line = line.strip()
    if line.startswith(b"remote:"):
        line = line[7:].lstrip()
    label, _, rest = line.partition(b":")
    stage = _PHASES.get(label)
    if not stage:
        return None
    event = {"stage": stage}
    count = _OBJECTS.match(rest.lstrip())
    if count:
        current, total, single = count.groups()
        event["items"] = int(current or single)
        if total:
            event["itemTotal"] = int(total)
    if stage in ("send", "receive"):
        for number, unit, rate in _SIZE.findall(rest):
            event["bytesPerSecond" if rate else "bytes"] = round(float(number) * _UNITS[unit])
        # Object counts do not predict pack size, especially for a single large PDF.
        if b"done." in rest and "bytes" in event:
            event["total"] = event["bytes"]
    return event


class TransferRate:
    """Measure transferred payload bytes in the last second, excluding local work."""
    def __init__(self, report, stage, total, offset=0):
        self.report, self.stage, self.total = report, stage, total
        self.size = offset
        self.started = time.monotonic()
        self.samples = deque()
        self.recent = 0
        report(stage, bytes=offset, total=total)

    def advance(self, count):
        self.size += count
        now = time.monotonic()
        self.samples.append((now,count))
        self.recent += count
        while self.samples[0][0] <= now-1:
            self.recent -= self.samples.popleft()[1]
        speed = round(self.recent/max(.05,min(1,now-self.started)))
        self.report(self.stage,bytes=self.size,total=self.total,bytesPerSecond=speed)


class JobProgress:
    def __init__(self, store, job_id):
        self.store = store
        self.job_id = job_id
        self.stage = None
        self.last_write = 0
        self.transferred = {}

    def __call__(self, stage, **values):
        now = time.monotonic()
        if stage == self.stage and now - self.last_write < 0.2 and values.get("bytes", -1) != values.get("total"):
            return
        self.last_write = now
        self.stage = stage
        snapshot = dict(stage=stage, updatedAt=round(time.time() * 1000), **values)
        try:
            # Status is advisory. Never hold up a Git pipe waiting for the UI's transaction.
            with self.store.connect() as db:
                db.execute("PRAGMA busy_timeout=10")
                db.execute(
                    "UPDATE jobs SET result=? WHERE id=? AND state='running'",
                    (encode({"progress": snapshot}), self.job_id),
                )
        except (sqlite3.Error, OSError):
            pass

    def record_transfer(self, stage, count):
        self.transferred[stage] = self.transferred.get(stage, 0) + count


def run_transfer(cmd, progress, *, cwd, env, creationflags, token, timeout=600):
    from note_sync_transport import measured_git
    command=cmd[2]
    with measured_git(cmd[-2], token, command, progress, sync_scratch(cwd)) as exchange:
        # The real credential is kept in the worker. Local Git receives only
        # this command's short-lived ticket, never the service bearer token.
        env.update(NO_PROXY="127.0.0.1",no_proxy="127.0.0.1")
        args=[*cmd[:-2],exchange.address,cmd[-1]]
        for n in range(int(env["GIT_CONFIG_COUNT"])):
            if env["GIT_CONFIG_KEY_"+str(n)]=="http.extraHeader":
                env["GIT_CONFIG_VALUE_"+str(n)]="X-Noter-Request: "+exchange.ticket
        return _run_git(args, progress, exchange, cwd=cwd, env=env, creationflags=creationflags,timeout=timeout)


def _run_git(cmd, progress, exchange, *, cwd, env, creationflags, timeout):
    """Read Git's carriage-return updates promptly, keeping only bounded error output."""
    env.update(LC_ALL="C", LANGUAGE="C", GIT_PROGRESS_DELAY="0")
    command = [*cmd[:3], "--progress", *cmd[3:]]
    proc = subprocess.Popen(
        command, cwd=cwd, env=env, creationflags=creationflags,
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
    )
    errors = bytearray()
    done = threading.Event()

    def consume(line):
        if not line or done.is_set():
            return
        event = git_event(line)
        if not event:
            errors.extend(line + b"\n")
            del errors[:-8192]
            return
        if not exchange.measuring:
            if event["stage"] in ("send","receive"):
                # At this point Git is still packaging the local RPC.
                event = {key:value for key,value in event.items() if key in ("items","itemTotal")}
                event["stage"]="pack"
            progress(**event)

    def drain():
        tail = b""
        with proc.stderr as stream:
            while chunk := stream.read1(16384):
                lines = re.split(rb"[\r\n]", tail + chunk)
                tail = lines.pop()[-4096:]
                for line in lines:
                    consume(line)
            consume(tail)

    reader = threading.Thread(target=drain, daemon=True, name="pdf-noter-git-progress")
    reader.start()
    try:
        proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()
        raise
    finally:
        reader.join(timeout=2)
        done.set()
    return subprocess.CompletedProcess(command, proc.returncode, b"", bytes(errors))
