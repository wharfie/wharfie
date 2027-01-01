"""External Linux proof for the Blood stage library. No SDK or engine imports."""

from base64 import urlsafe_b64encode
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory


PROBE, CONTRACT = map(Path, sys.argv[1:])
VECTORS = CONTRACT / "vectors"
PIN = "WHARFIE_PORTABLE_DESCRIPTOR_SHA256"
PATH = "WHARFIE_PORTABLE_DESCRIPTOR"
LIMIT = 1_048_576
CASE_BUNDLE_SHA256 = "fafa8ebb54b82c6684818b66de33d005d9ebd6c37cef503826dda741b0fca6bf"
STATUS = {"DESCRIPTOR": 2, "USAGE": 2, "MAPPER": 2, "UNSUPPORTED": 5, "INTEGRITY": 6}


def check_bundle():
    sources = json.loads((CONTRACT / "profiles.json").read_bytes())["suiteFiles"]
    members = [CONTRACT / name for name in sources]
    members.extend(p for p in VECTORS.rglob("*") if p.is_file())
    digest = sha256()
    for path in sorted(members, key=lambda p: p.as_posix().encode()):
        data = path.read_bytes()
        digest.update(path.relative_to(CONTRACT).as_posix().encode() + b"\0")
        digest.update(str(len(data)).encode() + b"\0" + data)
    assert len(members) == 32 and digest.hexdigest() == CASE_BUNDLE_SHA256
    print(f"Case bundle SHA-256 ({len(members)} files): {digest.hexdigest()}", flush=True)


def encode(v):
    # Only conventional non-index ASCII keys and integer numbers here.
    # Spelling-sensitive literals go straight from bytes to Blood.
    return json.dumps(v, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()


def triple(domain, prefix, raw):
    digest = sha256(domain.encode() + b"\0" + raw).digest()
    token = prefix + "_" + urlsafe_b64encode(digest).rstrip(b"=").decode()
    return dict(canonicalHex=raw.hex(), sha256=digest.hex(), id=token)


def revision(d):
    body = dict(kind="portableRevision", schemaVersion=1, contract=d["contract"],
                descriptorVersion=d["descriptorVersion"], engine=d["engine"], inputs=d["inputs"])
    return triple(d["revisionScheme"], "wrv1", encode(body))


def measure(data):
    return dict(bytes=len(data), sha256=sha256(data).hexdigest())


def put(path, data, mode):
    path.unlink(missing_ok=True)
    path.write_bytes(data)
    path.chmod(mode)


def invoke(label, program, args, env, data=b"", error=None):
    p = subprocess.run([program, *args], input=data, env=env, capture_output=True, timeout=20)
    expected = (STATUS[error], (error + "\n").encode()) if error else (0, b"")
    assert (p.returncode, p.stderr) == expected, (label, p.returncode, error, len(p.stderr))
    assert not error or not p.stdout, label
    return p.stdout


class Fixture:
    def __init__(self, root):
        self.folder = root / "stage"
        self.folder.mkdir(0o700)
        self.engine = self.folder / "engine"
        self.handler = self.folder / "handler"
        self.file = self.folder / "descriptor.json"
        self.program = PROBE.read_bytes()
        self.app = b"#!/bin/sh\nexit 99\n"
        self.descriptor = json.loads((CONTRACT / "descriptor.json").read_bytes())
        self.descriptor.update(engine="blood", payloads=dict(
            engine=measure(self.program), handler=measure(self.app)))
        self.raw = encode(self.descriptor)
        self.pin = sha256(self.raw).hexdigest()
        put(self.engine, self.program, 0o500)
        put(self.handler, self.app, 0o500)

    def stage(self, raw):
        env = {PATH: str(self.file), PIN: sha256(raw).hexdigest()}
        put(self.file, raw, 0o400)
        return env

    def check(self, label, raw, error=None):
        out = invoke(label, self.engine, ["load"], self.stage(raw), error=error)
        if not error:
            assert out == (revision(json.loads(raw))["id"] + "\n").encode(), label


def admissions(f):
    env = f.stage(f.raw)
    mapped = dict(path="/missing")
    out = invoke("initial", f.engine, ["request", "check", "check"], env, encode(mapped))
    result = json.loads(out)
    assert result["binding"]["input"] == result["selected"] == mapped
    assert result["binding"]["revisionId"] == revision(f.descriptor)["id"]
    assert result["binding"]["caller"] == {"metadata": {}}
    assert result["stepId"] == result["activityId"] == "capture"
    invoke("relative", f.engine, ["request", "check", "check"], env, b'{"path":"x"}', "MAPPER")
    print("admission: mapped, bound and selected; relative refused", flush=True)


if __name__ == "__main__":
    check_bundle()
    with TemporaryDirectory() as temp:
        fixture = Fixture(Path(temp))
        fixture.check("valid", fixture.raw)
        fixture.check("matched-trailing", fixture.raw + b"[]", "DESCRIPTOR")
        changed = deepcopy(fixture.descriptor)
        changed["contract"]["profile"] = "local.v1"
        fixture.check("profile", encode(changed), "UNSUPPORTED")
        invoke("stale", fixture.engine, ["load"], {PATH: str(fixture.file), PIN: fixture.pin},
               error="INTEGRITY")
        admissions(fixture)
