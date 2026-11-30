"""Read and stamp the numbered properties immediately following a release version."""
import os
from pathlib import Path
import re
import tempfile


VERSION_FIELD = re.compile(r"""\bversion\s*:\s*(['"])(\d+\.\d+\.\d+)\1\s*,""")
MARKER_FIELD = re.compile(r"\s*(languageUpdate|pushed)\s*:\s*([^,}]+),")


def write_atomic(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, filename = tempfile.mkstemp(dir=str(path.parent))
    temp = Path(filename)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as out:
            out.write(content)
            out.flush()
            os.fsync(out.fileno())
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


def release_markers(history):
    rows = {}
    for declaration in VERSION_FIELD.finditer(history):
        version = declaration.group(2)
        if version in rows:
            raise ValueError("Repeated application version: " + version)
        fields = rows[version] = {}
        pos = declaration.end()
        while True:
            field = MARKER_FIELD.match(history, pos)
            if not field:
                break
            name, number = field.group(1), field.group(2).strip()
            if name in fields or not re.fullmatch(r"[1-9]\d*", number):
                raise ValueError("Invalid " + name + " in " + version)
            fields[name] = int(number)
            pos = field.end()
    for name in ("languageUpdate", "pushed"):
        numbers = [row[name] for row in reversed(list(rows.values())) if name in row]
        if numbers != list(range(1, len(numbers) + 1)):
            raise ValueError(name + " numbers must be consecutive in release order")
    return rows


def record_marker(path, version, name):
    if name not in ("languageUpdate", "pushed"):
        raise ValueError("Unknown release marker")
    history = path.read_bytes().decode("utf-8")
    rows = release_markers(history)
    if version not in rows:
        raise ValueError("Missing release " + version)
    if name in rows[version]:
        return rows[version][name]
    number = 1 + sum(name in fields for fields in rows.values())
    declaration = next(m for m in VERSION_FIELD.finditer(history) if m.group(2) == version)
    pos = declaration.end()
    updated = history[:pos] + " " + name + ":" + str(number) + "," + history[pos:]
    release_markers(updated)  # Reject an insertion that would renumber published entries.
    write_atomic(path, updated)
    return number


def public_numbers(history, version):
    """Return the local public baseline and the sequence for packaging this version."""
    rows = release_markers(history)
    if next(iter(rows), None) != version:
        raise ValueError("Build version differs from release history")
    baseline = sum("pushed" in fields for fields in rows.values())
    return baseline, rows[version].get("pushed", baseline + 1)


def release_identity(history, version):
    """Chronological app revision and latest language milestone included in this build."""
    rows = release_markers(history)
    if next(iter(rows), None) != version:
        raise ValueError("Build version differs from release history")
    return {"revision": len(rows), "languageUpdate": max(row.get("languageUpdate", 0) for row in rows.values())}


def confirm_push(path, version, remote_refs, expected):
    """The version tag, or all specified branch tips, must exist on GitHub."""
    if not expected:
        expected = {"refs/tags/v" + version: None}
    for ref, target in expected.items():
        actual = remote_refs.get(ref, "")
        if not re.fullmatch(r"[0-9a-f]{40}", actual) or (target is not None and actual != target):
            raise ValueError("GitHub has not confirmed " + ref)
    return record_marker(path, version, "pushed")


if __name__ == "__main__":
    import argparse
    import subprocess
    import sys

    root = Path(__file__).resolve().parents[1]
    sys.path.insert(0, str(root))
    from release_channel import REPOSITORY, VERSION

    parser = argparse.ArgumentParser(description="Record one completed GitHub milestone")
    parser.add_argument("version", help="Application version, for example 0.9.1")
    parser.add_argument("--branch", nargs=2, action="append", default=[], metavar=("NAME", "COMMIT"),
                        help="Verify this published branch at a full commit SHA; repeat for a group")
    args = parser.parse_args()
    if not VERSION.fullmatch(args.version):
        parser.error("Invalid application version")
    expected = {}
    for branch, sha in args.branch:
        ref = "refs/heads/" + branch
        if ref in expected or not re.fullmatch(r"[0-9a-f]{40}", sha):
            parser.error("Specify each branch once with a full commit SHA")
        expected[ref] = sha
    try:
        output = subprocess.check_output(["git", "ls-remote", "--refs", REPOSITORY + ".git",
                                          *(expected or ["refs/tags/v" + args.version])],
                                         env=dict(os.environ, GIT_TERMINAL_PROMPT="0"), timeout=30, text=True)
        refs = {ref: sha for sha, ref in (line.split("\t") for line in output.splitlines())}
        print("pushed" + str(confirm_push(root / "web/version-history.js", args.version, refs, expected)))
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        parser.exit(1, str(error) + "\n")
