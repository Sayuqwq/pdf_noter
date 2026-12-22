"""Install the personal sync listener on Raspberry Pi OS. Requires an already mounted USB drive."""

import argparse
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import pwd
import secrets
import shutil
import socket
import stat
import subprocess
import tempfile

from storage import UsbStore


HERE = Path(__file__).resolve().parent
INSTALL = Path("/opt/pdfnoter-sync")
CONFIG = Path("/etc/pdfnoter-sync")
NAME = "pdfnoter-sync"
UNIT = Path("/etc/systemd/system/pdfnoter-sync.service")


def check(condition, message):
    if not condition:
        raise SystemExit(message)


def output(*args):
    return subprocess.check_output(args, text=True).strip()


def write_private(path, contents, mode, gid=0):
    fd, name = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as file:
            file.write(contents)
            file.flush()
            os.fchmod(file.fileno(), mode)
            os.fchown(file.fileno(), 0, gid)
            os.fsync(file.fileno())
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def install():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mount", type=Path, required=True, help="Existing USB filesystem mount point")
    parser.add_argument("--listen", default="0.0.0.0", help="IPv4 address for the listener")
    parser.add_argument("--port", type=int, default=8731)
    parser.add_argument("--rotate-token", action="store_true")
    args = parser.parse_args()
    check(os.geteuid() == 0, "Run the installer with sudo.")
    model = Path("/proc/device-tree/model")
    check(model.is_file() and b"Raspberry Pi" in model.read_bytes(), "Expected a Raspberry Pi.")
    check(shutil.which("git") and (Path(output("git", "--exec-path")) / "git-http-backend").is_file(),
          "Install the Raspberry Pi OS git package first.")
    check(shutil.which("systemctl") and Path("/run/systemd/system").is_dir(), "A running systemd is required.")
    check(1 <= args.port <= 65535 and isinstance(ipaddress.ip_address(args.listen), ipaddress.IPv4Address),
          "Invalid listen address or port.")
    mount = args.mount.resolve(strict=True)
    check(mount != Path("/") and mount.is_mount(), "Select the existing USB mount point.")
    info = json.loads(output("findmnt", "-J", "-M", str(mount), "-o", "TARGET,SOURCE,UUID,MAJ:MIN"))
    filesystems = info.get("filesystems", [])
    check(len(filesystems) == 1 and Path(filesystems[0]["target"]) == mount, "Ambiguous mount point.")
    volume = filesystems[0]
    block = Path("/dev/block") / volume["maj:min"]
    check("usb" in output("lsblk", "-snr", "-o", "TRAN", str(block)).split(), "Selected storage is not on a USB bus.")
    check(volume["uuid"], "USB filesystem has no UUID.")
    identity = Path("/dev/disk/by-uuid", volume["uuid"])
    check(stat.S_ISBLK(identity.stat().st_mode) and identity.stat().st_rdev == mount.stat().st_dev,
          "USB filesystem device and UUID do not match.")
    check(not os.statvfs(mount).f_flag & os.ST_RDONLY, "USB filesystem is read-only.")
    config_path = CONFIG / "config.json"
    previous = json.loads(config_path.read_bytes()) if config_path.exists() else {}
    if previous:
        check(previous["uuid"] == volume["uuid"], "Existing sync service is bound to another drive.")
    else:
        # Detect collisions before changing the system or allocating the first token.
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.bind((args.listen, args.port))

    try:
        account = pwd.getpwnam(NAME)
    except KeyError:
        subprocess.run(["useradd", "--system", "--user-group", "--no-create-home", "--home-dir", "/nonexistent",
                        "--shell", "/usr/sbin/nologin", NAME], check=True)
        account = pwd.getpwnam(NAME)
    data = mount / "PDFNoterSync"
    if data.exists():
        check(not data.is_symlink() and data.is_dir() and
              (previous or (data / "catalog.sqlite3").is_file() or not any(data.iterdir())),
              "The target USB directory contains unrecognized data.")
    else:
        data.mkdir(mode=0o750)
    if data.stat().st_uid != account.pw_uid:
        try:
            os.chown(data, account.pw_uid, account.pw_gid)
        except PermissionError:
            pass  # Non-POSIX filesystems may use UID/GID mount options instead.
    service_account = account
    def probe(user):
        return subprocess.run(["runuser", "-u", user.pw_name, "--", "/usr/bin/python3", "-c",
                               "import os,sys,tempfile;from pathlib import Path;"
                               "d=tempfile.TemporaryDirectory(dir=sys.argv[1]);p=Path(d.name)/'probe';"
                               "p.write_bytes(b'1');os.replace(p,p.with_suffix('.new'));d.cleanup()", str(data)],
                              capture_output=True).returncode == 0
    with UsbStore(mount, volume["uuid"]).open():
        if not probe(service_account):
            # Desktop-mounted FAT/exFAT assigns one fixed owner to every entry.
            # Keep that mount intact. Only the service's USB subtree is writable in its namespace.
            fs = output("findmnt", "-n", "-M", str(mount), "-o", "FSTYPE")
            uid = mount.stat().st_uid
            check(fs in {"vfat", "exfat", "ntfs", "ntfs3", "fuseblk"} and uid != 0 and uid == data.stat().st_uid,
                  "Give the service account write access to the PDFNoterSync directory.")
            service_account = pwd.getpwuid(uid)
            check(probe(service_account), "The non-root USB mount owner cannot write to PDFNoterSync.")

    source_names = ("service.py", "storage.py", "pre_receive.py", "hooks/pre-receive")
    revision = hashlib.sha256()
    for name in source_names:
        revision.update((HERE / name).read_bytes())
    INSTALL.mkdir(mode=0o755, exist_ok=True)
    version = INSTALL / revision.hexdigest()[:24]
    if not version.exists():
        stage = Path(tempfile.mkdtemp(dir=INSTALL))
        try:
            stage.chmod(0o755)
            (stage / "hooks").mkdir(mode=0o755)
            for name in source_names:
                target = stage / name
                shutil.copyfile(HERE / name, target)
                target.chmod(0o755 if name.startswith("hooks/") else 0o644)
            os.replace(stage, version)
        finally:
            if stage.exists():
                shutil.rmtree(stage)
    CONFIG.mkdir(mode=0o750, exist_ok=True)
    os.chown(CONFIG, 0, account.pw_gid)
    CONFIG.chmod(0o750)
    secret = CONFIG / "client-token"
    if args.rotate_token or not secret.exists():
        write_private(secret, (secrets.token_urlsafe(40) + "\n").encode(), 0o600)
    token_hash = hashlib.sha256(secret.read_bytes().strip()).hexdigest()
    settings = dict(mount=str(mount), uuid=volume["uuid"], listen=args.listen, port=args.port, tokenSha256=token_hash)
    write_private(config_path, (json.dumps(settings) + "\n").encode(), 0o640, account.pw_gid)
    new_link = INSTALL / ("current-" + secrets.token_hex(6))
    new_link.symlink_to(version.name, target_is_directory=True)
    os.replace(new_link, INSTALL / "current")
    raw_path = str(data).replace("%", "%%")
    check(all(ord(c) >= 32 for c in raw_path), "Control characters in the mount name are unsupported.")
    path_value = json.dumps(raw_path, ensure_ascii=False)
    mount_unit = output("systemd-escape", "--path", "--suffix=mount", str(mount))
    unit = (HERE / "pdfnoter-sync.service").read_text(encoding="utf-8")
    unit = unit.replace("User=pdfnoter-sync", "User=" + str(service_account.pw_uid))
    unit = unit.replace("After=network.target local-fs.target", "After=network.target local-fs.target " + mount_unit +
                        "\nBindsTo=" + mount_unit)
    unit = unit.replace("ProtectSystem=full", "ProtectSystem=strict\nProtectHome=yes\nReadWritePaths=" + path_value)
    write_private(UNIT, unit.encode(), 0o644)
    # Recreate the service mount namespace when the USB is reinserted, including desktop automounts.
    watch = ("[Unit]\nDescription=Start PDF Noter when its USB notes directory appears\n"
             "[Path]\nPathExists=" + raw_path + "\nUnit=pdfnoter-sync.service\n"
             "[Install]\nWantedBy=multi-user.target\n")
    write_private(UNIT.with_suffix(".path"), watch.encode(), 0o644)
    for args in (["daemon-reload"], ["enable", "--now", NAME + ".path"], ["restart", NAME],
                 ["is-active", "--quiet", NAME]):
        subprocess.run(["systemctl", *args], check=True)
    print("PDF Noter sync listening on port %d. Display the client token with sudo cat /etc/pdfnoter-sync/client-token."
          % settings["port"])


if __name__ == "__main__":
    install()
