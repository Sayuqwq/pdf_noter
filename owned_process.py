"""Start a Python helper with a process handle for the actual interpreter."""
import os
import subprocess
import sys


def start_owned_helper(command, **options):
    if (os.name == 'nt' and not getattr(sys, 'frozen', False)
            and sys.prefix != sys.base_prefix and command[0] == sys.executable):
        # A Windows venv's python.exe starts another process. Launch that
        # interpreter directly with the same venv, so pid/wait/terminate all
        # refer to the helper that owns the service or dialog.
        command = [sys._base_executable, *command[1:]]
        options['env'] = dict(options.get('env', os.environ), __PYVENV_LAUNCHER__=sys.executable)
    return subprocess.Popen(command, **options)
