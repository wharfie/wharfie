"""Linux-only fault driver. Observe the owner, the orphaned guard and real PIDs."""

import ctypes
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time


def wait_for(observe, seconds=10):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        value = observe()
        if value:
            return value
        time.sleep(.005)
    raise TimeoutError(observe)


def gone(pid):
    found, status = os.waitpid(pid, os.WNOHANG)
    if not found:
        return False
    assert status == 0, (pid, status)
    return True


def trial(root, case):
    shutil.copyfile(Path(__file__).with_name("activity.py"), root / "activity.py")
    (root / "case").write_text(case)
    if case == "file":
        (root / "file").touch()
    with open(os.devnull, "rb") as sentinel:
        owner = subprocess.Popen([executable], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                 cwd=root, pass_fds=(sentinel.fileno(),),
                                 env={"OPERATOR_CANARY": "must-not-cross"})
    ready = root / "ready"
    wait_for(lambda: ready.exists() and ready.stat().st_size)
    guard = int(ready.read_text())
    assert os.getsid(guard) == guard
    assert (root / "scratch").stat().st_mode & 0o777 == 0o700
    assert not (root / "started").exists()
    if case != "unstarted":
        (root / "admit").touch()
        wait_for((root / "synced").exists)
        frame = (root / "started").read_bytes()
        assert int.from_bytes(frame[:4], "big") == len(frame) - 4
        assert json.loads(frame[4:])["deadlineUnixMs"] == int((root / "synced").read_text())
    if case in ("pipe", "file"):
        (root / "release").touch()
        assert owner.wait(timeout=15) == 0
        evidence = (root / "evidence").read_text()
        print(json.dumps(dict(case=case, evidence=evidence)))
        assert (root / "received").read_bytes() == frame
        assert owner.stdout.read() == b"ELIGIBLE"
        return
    owner.kill()
    assert owner.wait(timeout=2) == -9
    wait_for(lambda: gone(guard))
    assert not (root / "scratch").exists()
    assert not (root / "init").exists()
    assert owner.stdout.read() == b""
    print(json.dumps(dict(case=case, owner=owner.pid, guard=guard, initializations=0)))


if __name__ == "__main__":
    executable = Path(sys.argv[1]).resolve(strict=True)
    assert ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0  # adopt orphaned guards
    for scenario in ("unstarted", "started", "pipe", "file"):
        with tempfile.TemporaryDirectory() as tmp:
            trial(Path(tmp), scenario)
