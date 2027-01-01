"""Test-only control: the installed exchange with its inspection wait set to zero."""

from pathlib import Path
import signal
import sys

sys.path[0] = sys.argv[1]
import supervisor

supervisor.INSPECT_WAIT = 0
signal.alarm(120)
supervisor.Supervisor(Path(sys.argv[2])).exchange(sys.stdin.buffer, sys.stdout.buffer)
