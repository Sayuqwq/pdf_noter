"""Build signed GitHub assets and a self-contained Windows archive in an empty directory."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from ocr_component import OcrComponent
from release_channel import PACKS, encode, file_digest, group, parse_index, unpack_channel
from tools.release_milestones import public_numbers, release_identity
from tools.source_release import write_source_archive
from tools.stage_update import HOSTS, HOST_PROTOCOL, build_hosts, runtime_file


def descriptor(path):
    return {"name":path.name, "size":path.stat().st_size, "sha256":file_digest(path)}


def make(release, ocr_zip, out, sequence, public_key, container):
    if out.exists() and any(out.iterdir()):
        raise ValueError("Choose a new/empty output directory.")
    out.mkdir(parents=True, exist_ok=True)
    manifest = json.loads((release/"release-manifest.json").read_bytes())
    version = manifest["version"]
    history = (release/"_internal/web/version-history.js").read_text(encoding="utf-8")
    _, expected = public_numbers(history, version)
    identity = release_identity(history, version)
    if sequence is not None and sequence != expected:
        raise ValueError("Expected public release sequence " + str(expected))
    if manifest.get("browser",{}).get("distribution") != "ungoogled-chromium":
        raise ValueError("Use a public runtime build.")
    write_source_archive(ROOT, release, out, version, manifest.get("correspondingSourceSHA256"))
    sequence = expected
    manifest["publicSequence"] = sequence
    manifest.update(identity)
    files = {k:v for k,v in manifest["files"].items() if runtime_file(k)}
    manifest["files"] = files
    if (any(n.lower().endswith((".map",".pdf",".notes.zip",".sqlite3",".pdb")) for n in files)
            or any(file_digest(release/n) != sha for n,sha in files.items())):
        raise ValueError("Unexpected or changed runtime files.")
    packs = {}
    for kind in PACKS:
        names = [n for n in files if group(n)==kind]
        if not names:
            continue
        archive = out/(kind+".zip")
        with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
            for name in sorted(names):
                z.write(release/name, name)
        packs[kind] = descriptor(archive)
    target_ocr = out/"ocr.zip"
    try:
        os.link(ocr_zip,target_ocr)
    except OSError:
        shutil.copyfile(ocr_zip,target_ocr)
    index = {"manifest":manifest, "packs":packs, "ocr":descriptor(target_ocr)}
    index_file = out/"release-index.json"
    index_file.write_bytes(encode(index))
    channel = {"format":1, "version":version, "sequence":sequence, **identity, "index":descriptor(index_file)}
    parse_index(index_file.read_bytes(), channel)
    with tempfile.TemporaryDirectory(dir=str(out)) as work:
        work = Path(work)
        payload = work/"channel-payload.json"
        payload.write_bytes(encode(channel))
        subprocess.run(["powershell","-NoProfile","-File",str(ROOT/"tools/release_sign.ps1"),
                        "-Action","sign","-PublicKey",str(public_key),"-KeyContainer",container,
                        "-Payload",str(payload),"-OutputFile",str(out/"channel.json")],check=True)
        if unpack_channel((out/"channel.json").read_bytes(), json.loads(public_key.read_bytes())) != channel:
            raise ValueError("Signed public channel differs from the constructed release.")
        # Verify the exact OCR payload before exposing it under its pinned directory.
        component = OcrComponent(work/"ocr",pin=manifest["optionalOcr"]["manifestSHA256"])
        component.install(target_ocr)
        build_hosts(work)
        raw = encode(manifest)
        key = version+"-"+hashlib.sha256(raw).hexdigest()
        queue = "PDFNoter/.pdfnoter-updates/"
        slot = queue+key+"/"
        full = out/("PDFNoter-"+version+"-win-x64.zip")
        with zipfile.ZipFile(full, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
            for host in HOSTS:
                z.write(work/host, "PDFNoter/"+host)
            z.write(ROOT/"LICENSE","PDFNoter/LICENSE.txt")
            for name in ("README.md","SOURCE.md"):
                z.write(ROOT/"packaging/public"/name,"PDFNoter/"+name)
            z.writestr(queue+"state",key+"\n\n\n")
            z.writestr(queue+"hosts-installed",HOST_PROTOCOL)
            z.writestr(queue+"reader.use",b"")
            z.writestr(slot+"use.lock",b"")
            z.writestr(slot+"release-manifest.json",raw)
            for name in sorted(files):
                z.write(release/name,slot+name)
            for path in sorted(component.directory.rglob("*")):
                if path.is_file():
                    z.write(path,"PDFNoter/"+path.relative_to(work).as_posix())
        print(str(full), file_digest(full), flush=True)


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--release",type=Path,default=ROOT/"dist/PDFNoter")
    p.add_argument("--ocr",type=Path,required=True)
    p.add_argument("--out",type=Path,required=True)
    p.add_argument("--sequence",type=int,help="Optionally assert the public sequence computed from release history")
    p.add_argument("--key-container",default="PDFNoter-Stable-RS256-v1")
    a=p.parse_args()
    make(a.release.resolve(),a.ocr.resolve(),a.out.resolve(),a.sequence,
         a.release.resolve()/"_internal/packaging/release-key.json",a.key_container)
