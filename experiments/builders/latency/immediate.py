"""Test-only control: the installed exchange with its inspection wait set to zero."""

import os
from pathlib import Path
import signal
import sys

sys.path[0] = sys.argv[1]
import supervisor

supervisor.INSPECT_WAIT = 0
os.umask(0o077)
service = supervisor.Supervisor(Path(sys.argv[2]).resolve(strict=True))
signal.alarm(120)
service.exchange(sys.stdin.buffer, sys.stdout.buffer)
