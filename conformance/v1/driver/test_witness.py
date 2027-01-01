"""Direct witness checks. Run only with synthetic, private scratch data."""
import hashlib
import json
import os
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


def frame(value):
    data = json.dumps(value, separators=(",", ":")).encode()
    return struct.pack(">I", len(data)) + data


class Witness(unittest.TestCase):
    def setUp(self):
        private = tempfile.TemporaryDirectory()
        self.addCleanup(private.cleanup)
        self.root = Path(private.name)
        for journal in ["init", "entries", "wire", "synced"]:
            (self.root / journal).touch(0o600)

    def test_map_missing(self):
        env = {"WHARFIE_NATIVE_MODE": "mapper"}
        p = str(self.root / 'absent "\n')
        for args in [[], ["relative"], [p, p], ["x" * 4097], [b"/\xff"], [p]]:
            reply = subprocess.run([program, *args], env=env, capture_output=True,
                                   stdin=subprocess.DEVNULL, timeout=5)
            expected = frame({"input": {"path": p}, "processVersion": 1}) if args == [p] else b""
            self.assertEqual((reply.returncode, reply.stdout, reply.stderr),
                             (0 if expected else 2, expected, b""))
        self.assertEqual((self.root / "init").stat().st_size, 0)

    def test_entry_precedes_file_open(self):
        path = self.root / "late"
        gate = self.root / "hold-entry"
        gate.touch()
        start = frame(dict(input={"path": str(path)}, activityId="capture", attemptId="synthetic"))
        env = {"WHARFIE_NATIVE_MODE": "activity", "WHARFIE_SETTING_WITNESS": str(self.root)}
        with (self.root / "out").open("wb") as out, subprocess.Popen(
                [program], env=env, stdin=subprocess.PIPE, stdout=out, bufsize=0) as child:
            try:
                import time
                for byte in start:
                    child.stdin.write(bytes([byte]))
                end = time.monotonic() + 5
                while not (self.root / "synced").stat().st_size:
                    self.assertLess(time.monotonic(), end)
                    time.sleep(.002)
                self.assertEqual((self.root / "entries").read_bytes(),
                                 b'{"activityId":"capture","attemptId":"synthetic"}\n')
                self.assertFalse(path.exists())
                path.write_bytes(b"third\n")
                gate.unlink()
                self.assertEqual(child.wait(timeout=5), 0)  # stdin still open
            finally:
                child.kill()
        raw = (self.root / "out").read_bytes()
        self.assertEqual(struct.unpack(">I", raw[:4])[0], len(raw) - 4)
        self.assertEqual(json.loads(raw[4:])["result"], dict(
            path=str(path), bytes=6, sha256=hashlib.sha256(b"third\n").hexdigest()))
        self.assertEqual((self.root / "wire").read_bytes(), start + raw)


if __name__ == "__main__":
    os.umask(0o077)
    program = sys.argv.pop()
    unittest.main()
