"""The Linux window passes its owner secret through a private inherited pipe."""
import ctypes
import json
import os
import signal
import sys

from server import main


if __name__ == "__main__":
    os.umask(0o077)
    owner = json.loads(sys.stdin.buffer.readline(4096))
    # Stop the service if the desktop is killed before it can request shutdown.
    if ctypes.CDLL(None, use_errno=True).prctl(1, signal.SIGTERM, 0, 0, 0) != 0:
        sys.exit("Cannot monitor the reader process")
    if os.getppid() != owner["pid"]:
        sys.exit("Reader already closed")
    main(["--data-dir", sys.argv[1], "--port", "0", "--owner-pid", str(owner["pid"]),
          "--instance-id", owner["instance"], "--owner-token", owner["secret"]])
