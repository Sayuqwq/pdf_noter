"""Create the signed Linux-only update channel and corresponding public source."""
import argparse
import hashlib
import json
import re
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT))
from linux_boot import IDENTITY, PLATFORM, parse_index
from release_channel import encode, file_digest, unpack_channel
from tools.source_release import fingerprint, sources


def descriptor(path):
    return dict(name=path.name,size=path.stat().st_size,sha256=file_digest(path))


def make(build,destination,container):
    raw = (build/"release-manifest.json").read_bytes()
    manifest = json.loads(raw)
    identity = {k:manifest[k] for k in IDENTITY}
    version = identity["version"]
    entries = list(sources(ROOT))
    if not re.search(r'version:\s*"'+re.escape(version)+r'",\s*linuxPushed:\s*'+str(identity["sequence"])+r'\b',
                     dict(entries)["web/version-history.js"].decode("utf-8")):
        raise ValueError("Assign the Linux milestone before signing")
    if identity["platform"]!=PLATFORM or fingerprint(entries)!=manifest["correspondingSourceSHA256"]:
        raise ValueError("Build a fresh Linux archive from the approved source")
    if destination.exists() and any(destination.iterdir()):
        raise ValueError("Choose an empty release directory")
    destination.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination) as folder:
        work = Path(folder)
        full = work / ("PDFNoter-"+version+"-linux-x86_64.tar.gz")
        delta = work / "linux-app.tar.gz"
        for path in (full,delta):
            shutil.copyfile(build/path.name,path)
        with zipfile.ZipFile(work/("PDFNoter-"+version+"-linux-source.zip"),"w") as archive:
            for name, data in entries:
                item=zipfile.ZipInfo("PDFNoter-"+version+"/"+name,(1980,1,1,0,0,0))
                item.compress_type=zipfile.ZIP_DEFLATED
                archive.writestr(item,data)
        checksum = file_digest(full)
        # GNU sha256sum treats a CR from the Windows build host as part of the filename.
        (work/(full.name+".sha256")).write_bytes((checksum+"  "+full.name+"\n").encode("ascii"))
        index = work/"linux-index.json"
        index.write_bytes(encode(dict(identity,format=1,manifest=hashlib.sha256(raw).hexdigest(),
                                      full=descriptor(full),app=descriptor(delta))))
        payload = work/"payload.json"
        channel = dict(identity,format=1,index=descriptor(index))
        payload.write_bytes(encode(channel))
        key = ROOT/"packaging/release-key.json"
        signed = work/"linux-channel.json"
        subprocess.run(["powershell","-NoProfile","-File",str(ROOT/"tools/release_sign.ps1"),
                        "-Action","sign","-PublicKey",str(key),"-KeyContainer",container,
                        "-Payload",str(payload),"-OutputFile",str(signed)],check=True)
        payload.unlink()
        if unpack_channel(signed.read_bytes(),json.loads(key.read_bytes()),PLATFORM)!=channel:
            raise ValueError("Linux channel signature verification failed")
        parse_index(index.read_bytes(),channel)
        for path in work.iterdir():
            path.rename(destination/path.name)
    print(destination,checksum)


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build",type=Path,default=ROOT/"dist/linux")
    parser.add_argument("--out",type=Path,required=True)
    parser.add_argument("--key-container",default="PDFNoter-Stable-RS256-v1")
    args=parser.parse_args()
    make(args.build.resolve(),args.out.resolve(),args.key_container)
