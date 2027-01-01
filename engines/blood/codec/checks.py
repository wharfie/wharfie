"""Hosted external checks. Only the Blood process decodes test inputs."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys


PROBE, CONTRACT = map(Path, sys.argv[1:])
VECTORS = CONTRACT / "vectors"
LIMIT = 1_048_576
SUITE = "269cbbe7623ff30c05ff45f6603a095ec7f6e555c0cc9aa22247301d96653f0f"


def check_suite():
    registry = json.loads((CONTRACT / "profiles.json").read_bytes())
    members = [CONTRACT / name for name in registry["suiteFiles"]]
    members.extend(p for p in VECTORS.rglob("*") if p.is_file())
    digest = hashlib.sha256()
    for path in sorted(members, key=lambda p: p.as_posix().encode()):
        data = path.read_bytes()
        digest.update(path.relative_to(CONTRACT).as_posix().encode() + b"\0")
        digest.update(str(len(data)).encode() + b"\0" + data)
    assert len(members) == 30 and digest.hexdigest() == SUITE
    print(f"contract: {len(members)} members, sha256={digest.hexdigest()}", flush=True)


def run(name, data, *args, status=0):
    p = subprocess.run(
        [PROBE, *(args or ("document",))], input=data, capture_output=True, timeout=10
    )
    assert p.returncode == status and not p.stderr, (
        name, p.returncode, status, p.stderr[:300]
    )
    assert not status or not p.stdout, name
    return p.stdout


def identity(row, data, domain=None, prefix=None):
    domain = domain if domain is not None else row["domain"]
    prefix = prefix if prefix is not None else row["id"].partition("_")[0]
    out = run(row["name"], data, "identity", domain, prefix)
    sha, token, canonical = out.split(b"\n", 2)
    return sha.decode("ascii"), token.decode("ascii"), canonical


def vectors():
    answers = json.loads((VECTORS / "ids.json").read_bytes())
    assert answers["algorithm"] == "sha256" and answers["separatorHex"] == "00"
    # Literal U+2028 is data. Only byte 0a delimits rows.
    *lines, tail = (VECTORS / "canonical.raw").read_bytes().split(b"\n")
    assert not tail and len(lines) == len(answers["vectors"]) == 13
    rows = {}
    for row, line in zip(answers["vectors"], lines, strict=True):
        name = row["name"]
        assert name not in rows
        rows[name] = (row, line)
        expected = (row["sha256"], row["id"], line)
        assert identity(row, line) == expected, name
        print(f"identity-01 {name}: {len(line)} canonical bytes, hex + id match")
    for file, name in [("order", "codec"), ("escapes", "escapes")]:
        row, line = rows[name]
        data = (VECTORS / f"{file}.raw").read_bytes()
        assert identity(row, data) == (row["sha256"], row["id"], line), file
    rejects = sorted((VECTORS / "reject").iterdir())
    assert len(rejects) == 13
    for path in rejects:
        run(path.name, path.read_bytes(), status=2)
    print("codec-01 order, escapes; decode refusals:", *(p.stem for p in rejects))
    return rows


def identity_controls(rows):
    descriptor = json.loads((CONTRACT / "descriptor.json").read_bytes())
    locks = {k: v for k, v in descriptor["inputs"].items() if k != "algorithm"}
    locks.update({k: v["sha256"] for k, v in descriptor["payloads"].items()})
    assert len(locks) == 6
    for key, expected in locks.items():
        assert run(key, (key + "\n").encode(), "hash") == expected.encode(), key

    # Re-use the locked preimages. Check links before testing substitutions;
    # the consumer never supplies a projection or an expected result.
    def link(child, field, parent):
        _, data = rows[child]
        parent_id = rows[parent][0]["id"].encode()
        assert data.count(b'"' + field.encode() + b'":"' + parent_id + b'"') == 1

    link("plan", "revisionId", "revision")
    for step in ("capture", "wait", "verify"):
        activation = f"{step}-continuation"
        link(activation, "runId", "run")
        link(activation, "planId", "plan")
        if step != "wait":
            link(f"{step}-invocation", "continuationId", activation)
            link(f"{step}-attempt", "invocationId", f"{step}-invocation")
            for kind in ("invocation", "attempt"):
                link(f"{step}-{kind}", "runId", "run")

    wait, data = rows["wait-continuation"]
    timer, timer_data = rows["timer"]
    assert data == timer_data and timer["sha256"] != wait["sha256"]
    sha, token, _ = identity(timer, data, domain=wait["domain"])
    assert sha == wait["sha256"] and token != timer["id"]
    sha, token, _ = identity(timer, data, prefix="other")
    assert sha == timer["sha256"] and token == "other_" + timer["id"].partition("_")[2]
    for domain, prefix in [("", "wft"), ("test", ""), ("test", "a_b")]:
        run("bad label", data, "identity", domain, prefix, status=4)

    def changed(name, original, replacement):
        row, before = rows[name]
        assert before.count(original) == 1
        after = before.replace(original, replacement)
        sha, token, canonical = identity(row, after)
        assert canonical == after and sha != row["sha256"] and token != row["id"], name
        return token.encode()

    revision = changed("revision", b'"engine":"rust"', b'"engine":"blood"')
    changed("plan", rows["revision"][0]["id"].encode(), revision)
    for key in ("source", "dependencies", "runtime", "loader"):
        changed("revision", locks[key].encode(), locks["handler"].encode())
    changed("revision", b'"delayMs":2000', b'"delayMs":60000')
    changed("capture-continuation", b'"stepId":"capture"', b'"stepId":"verify"')
    changed("capture-attempt", b'"generation":1', b'"generation":2')
    for child, parent in [("invocation", "continuation"), ("attempt", "invocation")]:
        changed(f"capture-{child}", rows[f"capture-{parent}"][0]["id"].encode(),
                rows[f"verify-{parent}"][0]["id"].encode())
    print("identity-01 six raw locks; links, domain/prefix, revision, sibling and generation controls")


def boundaries():
    for mode, limit in [("authored", 64), ("document", 128)]:
        for n in (limit - 1, limit, limit + 1):
            data = b"[" * n + b"0" + b"]" * n
            status = 0 if n <= limit else (3 if mode == "authored" else 2)
            assert run(f"{mode}-{n}", data, mode, status=status) == (
                b"" if status else data
            )
    for n in (LIMIT - 1, LIMIT, LIMIT + 1):
        data = b'"' + b"x" * (n - 2) + b'"'
        assert run(f"bytes-{n}", data, status=2 if n > LIMIT else 0) == (
            b"" if n > LIMIT else data
        )
    print("codec-01 authored 63/64/65, document 127/128/129, raw bytes 1048575/6/7")


if __name__ == "__main__":
    check_suite()
    identity_controls(vectors())
    boundaries()
