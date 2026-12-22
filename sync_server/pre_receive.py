"""Check document identity and ancestry inside git-receive-pack's quarantine."""

import hashlib
import json
import re
import subprocess
import sys
import uuid


def git(*args):
    return subprocess.check_output(["git", *args], stderr=subprocess.DEVNULL)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def valid_ref(ref):
    if ref == "refs/heads/main":
        return True
    prefix = "refs/heads/devices/"
    if not ref.startswith(prefix):
        return False
    device = ref[len(prefix):]
    try:
        parsed = uuid.UUID(device)
    except ValueError:
        return False
    return device in (parsed.hex, str(parsed))


def digest_blob(oid):
    digest = hashlib.sha256()
    with subprocess.Popen(["git", "cat-file", "blob", oid], stdout=subprocess.PIPE) as child:
        for chunk in iter(lambda: child.stdout.read(1024 * 1024), b""):
            digest.update(chunk)
        if child.wait():
            raise ValueError("Cannot read the original PDF.")
    return digest.hexdigest()


def verify(updates):
    original = git("config", "--get", "pdfnoter.initialsha").decode().strip()
    heads = []
    for old, new, ref in updates:
        require(valid_ref(ref), "Only main and devices/<uuid> branches can be pushed.")
        require(new.strip("0"), "Branches cannot be deleted.")
        require(git("cat-file", "-t", new).strip() == b"commit", "A branch must point at a commit.")
        if old.strip("0"):
            require(subprocess.run(["git", "merge-base", "--is-ancestor", old, new]).returncode == 0,
                    "Fetch remote changes before pushing.")
        heads.append(new)

    states = {}

    def snapshot(commit):
        if commit not in states:
            spec = commit + ":manifest.json"
            require(int(git("cat-file", "-s", spec)) <= 64 * 1024 * 1024, "Note manifest is too large.")
            manifest = json.loads(git("cat-file", "blob", spec))
            sha = manifest["pdfSha256"]
            require(isinstance(sha, str) and re.fullmatch(r"[0-9a-f]{64}", sha), "Invalid PDF fingerprint.")
            require(type(manifest["pageCount"]) is int and manifest["pageCount"] > 0, "Invalid PDF page count.")
            lineage = manifest.get("ocrLineage", [])
            require(isinstance(lineage, list) and all(
                isinstance(edge, list) and len(edge) == 2 and
                all(isinstance(s, str) and re.fullmatch(r"[0-9a-f]{64}", s) for s in edge) for edge in lineage
            ), "Invalid OCR lineage.")
            if lineage:
                trail = [lineage[0][0]]
                for before, after in lineage:
                    require(before == trail[-1], "OCR lineage must be continuous.")
                    trail.append(after)
                require(len(set(trail)) == len(trail) and trail[-1] == sha,
                        "OCR lineage must end at the current PDF without a cycle.")
            blob = git("rev-parse", "--verify", commit + ":original.pdf").decode().strip()
            states[commit] = (sha, blob, lineage)
        return states[commit]

    verified_blobs = {}
    records = git("rev-list", "--reverse", "--topo-order", *heads, "--not", "--all").splitlines()
    for line in records:
        commit = line.decode("ascii")
        sha, blob, lineage = snapshot(commit)
        entries = git("ls-tree", "-rz", commit).split(b"\0")
        require(all(item.startswith(b"100644 blob ") for item in entries if item),
                "A note snapshot must contain only regular data files.")
        parents = git("show", "-s", "--format=%P", commit).decode().split()
        if not parents:
            require(sha == original, "First snapshot must match the registered PDF SHA-256.")
        predecessors = [snapshot(parent) for parent in parents]
        roots = [state[0] for state in predecessors] or [original]
        for previous in roots:
            if previous != sha:
                # A new digest is admitted only through an explicit forward OCR chain.
                cursor = previous
                for before, after in lineage:
                    if before == cursor:
                        cursor = after
                require(cursor == sha, "Original PDF differs without matching OCR lineage.")
        if not any(p_sha == sha and p_blob == blob for p_sha, p_blob, _ in predecessors):
            if blob not in verified_blobs:
                verified_blobs[blob] = digest_blob(blob)
            require(verified_blobs[blob] == sha, "Original PDF bytes do not match manifest SHA-256.")


if __name__ == "__main__":
    try:
        verify([line.split() for line in sys.stdin if line.strip()])
    except (ValueError, KeyError, TypeError, OSError, subprocess.CalledProcessError) as exc:
        message = str(exc) if type(exc) is ValueError else "Invalid or incomplete note snapshot."
        print("PDF Noter: " + message[:300], file=sys.stderr)
        sys.exit(1)
