"""Hosted external checks. Only the Blood process decodes test inputs."""

from base64 import urlsafe_b64encode
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import subprocess
import sys


PROBE, CONTRACT = map(Path, sys.argv[1:])
VECTORS = CONTRACT / "vectors"
LIMIT = 1_048_576
CASE_BUNDLE_SHA256 = "fafa8ebb54b82c6684818b66de33d005d9ebd6c37cef503826dda741b0fca6bf"


def check_case_bundle():
    registry = json.loads((CONTRACT / "profiles.json").read_bytes())
    members = [CONTRACT / name for name in registry["suiteFiles"]]
    members.extend(p for p in VECTORS.rglob("*") if p.is_file())
    digest = hashlib.sha256()
    for path in sorted(members, key=lambda p: p.as_posix().encode()):
        data = path.read_bytes()
        digest.update(path.relative_to(CONTRACT).as_posix().encode() + b"\0")
        digest.update(str(len(data)).encode() + b"\0" + data)
    assert len(members) == 32 and digest.hexdigest() == CASE_BUNDLE_SHA256
    print(f"Case bundle SHA-256 ({len(members)} files): {digest.hexdigest()}", flush=True)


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
    for file, name in [("order", "codec"), ("order-equivalent", "codec"), ("escapes", "escapes")]:
        row, line = rows[name]
        data = (VECTORS / f"{file}.raw").read_bytes()
        assert identity(row, data) == (row["sha256"], row["id"], line), file
        assert run(file, data) == line
        wrapped = b'{"value":' + data + b"}"
        assert run(file, wrapped, "select") == b'{"value":' + line + b"}"
    assert run("safe spellings", b"[1.0,1e2,1.50]") == b"[1,100,1.5]"
    rejects = sorted((VECTORS / "reject").iterdir())
    assert len(rejects) == 14
    for path in rejects:
        raw = path.read_bytes()
        run(path.name, raw, status=2)
        run(path.name, b'{"value":' + raw + b"}", "select", status=2)
    print("codec-01 raw + nested: order, order-equivalent, escapes; safe spellings; decode refusals:",
          *(p.stem for p in rejects))
    return rows


def raw_hash(name, data):
    expected = hashlib.sha256(data).hexdigest()
    assert run(name, data, "hash") == expected.encode(), name
    return expected


def projection(value):
    # Only the fixture's ASCII, non-index keys and small integer fields.
    # Never round-trip the raw number, escape or ordering vectors in Python.
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode("ascii")


def exact(row, data, domain=None, prefix=None):
    domain = domain if domain is not None else row["domain"]
    prefix = prefix if prefix is not None else row["id"].partition("_")[0]
    digest = hashlib.sha256(domain.encode() + b"\0" + data).digest()
    token = prefix + "_" + urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    expected = (digest.hex(), token, data)
    assert identity(row, data, domain, prefix) == expected, row["name"]
    return expected


def chain(rows, descriptor, changed):
    # Construct every downstream preimage from independently computed IDs.
    # No probe output becomes an input, even on the signing-only control.
    checked = []

    def emit(name, value):
        row, original = rows[name]
        data = projection(value) if value is not None else original
        sha, token, _ = exact(row, data)
        checked.append(name)
        different = len(checked) in changed
        assert (data != original) == different, name
        assert (sha != row["sha256"]) == (token != row["id"]) == different, name
        return token

    contract = descriptor["contract"]
    app = contract["appId"]
    definition = contract["workflows"]["check"]
    assert descriptor["revisionScheme"] == rows["revision"][0]["domain"]
    revision = emit("revision", dict(
        kind="portableRevision", schemaVersion=1, contract=contract,
        descriptorVersion=descriptor["descriptorVersion"],
        engine=descriptor["engine"], inputs=descriptor["inputs"],
    ))
    plan = emit("plan", dict(kind="workflowPlan", schemaVersion=1, appId=app,
                             definition=definition, revisionId=revision, workflowId="check"))
    run_id = emit("run", dict(appId=app, idempotencyKey="check"))
    for index, step in enumerate(definition["steps"]):
        name = step["id"]
        key = dict(runId=run_id, stepId=name, stepIndex=index)
        activation = dict(key, planId=plan)
        continuation = emit(f"{name}-continuation", activation)
        if step["kind"] == "timer":
            emit("timer", activation)
        else:
            invocation = emit(f"{name}-invocation", dict(
                key, activityId=step["activity"], continuationId=continuation,
            ))
            emit(f"{name}-attempt", dict(runId=run_id, invocationId=invocation, generation=1))
    emit("codec", None)
    emit("escapes", None)
    assert checked == list(rows)


def identity_controls(rows):
    raw = (CONTRACT / "descriptor.json").read_bytes()
    descriptor = json.loads(raw)
    recipe = json.loads((CONTRACT / "schedules.json").read_bytes())["probes"]["identity-01"]
    canonical = projection(descriptor)
    assert run("descriptor", raw) == canonical
    assert run("canonical descriptor", canonical) == canonical
    run("second document", canonical + b"[]", status=2)
    print("codec-01: canonical descriptor accepted; trailing [] rejected in decode")
    raw_hash("descriptor", raw)
    for n in (0, 55, 56, 63, 64, 65, 119, 120, 127, 128, 129, LIMIT):
        raw_hash(f"bytes-{n}", (bytes(range(256)) * (n // 256 + 1))[:n])
    locks = {k: v for k, v in descriptor["inputs"].items() if k != "algorithm"}
    locks.update({k: v["sha256"] for k, v in descriptor["payloads"].items()})
    assert len(locks) == 6
    for key, expected in locks.items():
        assert raw_hash(key, (key + "\n").encode()) == expected, key
    print("hash: six locks, descriptor, padding and block boundaries, 1 MiB")

    chain(rows, descriptor, [])
    assert recipe["changedRows"] == [1, 2, *range(4, 12)] and recipe["sameRows"] == [3, 12, 13]
    for key, change in recipe["changes"].items():
        subject = deepcopy(descriptor)
        if key == "engine":
            subject["engine"] = change["engine"]
        elif key == "delay":
            steps = subject["contract"]["workflows"]["check"]["steps"]
            steps[change["stepIndex"]]["delayMs"] = change["delayMs"]
        else:
            subject["inputs"][key] = raw_hash(key, change["lockUtf8"].encode())
        chain(rows, subject, recipe["changedRows"])
        print(f"identity-01 {key}: 13 exact triples, 10 changed")

    signing = recipe["signing"]
    signed = deepcopy(descriptor)
    payload = signed["payloads"][signing["payload"]]
    for field in ("beforeUtf8", "afterUtf8"):
        data = signing[field].encode()
        measured = dict(bytes=len(data), sha256=raw_hash(field, data))
        if field == "beforeUtf8":
            assert measured == payload
        else:
            assert measured["sha256"] != payload["sha256"] and measured["bytes"] > payload["bytes"]
            payload.update(measured)
    chain(rows, signed, [])
    print("identity-01 signing: changed engine payload, 13 unchanged triples")

    for name, link in recipe["links"].items():
        row, line = list(rows.values())[link["row"] - 1]
        data = projection(dict(json.loads(line), **link["replace"]))
        sha, token, _ = exact(row, data, link["domain"], link["prefix"])
        assert sha != row["sha256"] and token != row["id"], name
        if name == "swapped-domain":
            wait, original = rows["wait-continuation"]
            assert data == original and sha == wait["sha256"] and token.startswith("wft_")
        print(f"identity-01 {name}: exact {row['name']} substitution {token}")

    timer, data = rows["timer"]
    sha, token, _ = exact(timer, data, prefix="other")
    assert sha == timer["sha256"] and token == "other_" + timer["id"].partition("_")[2]
    for domain, prefix in [("", "wft"), ("test", ""), ("test", "a_b")]:
        run("bad label", data, "identity", domain, prefix, status=4)
    for label in ("domain", "prefix"):
        run(label, b'"ab"', label)
        run(f"NUL in {label}", br'"a\u0000b"', label, status=4)

    # Additional wrong-role locks and cross-step parents, outside the recipe.
    revision, line = rows["revision"]
    for key in ("source", "dependencies", "runtime", "loader"):
        value = json.loads(line)
        value["inputs"][key] = locks["handler"]
        sha, token, _ = exact(revision, projection(value))
        assert sha != revision["sha256"] and token != revision["id"], key
    for child, field, replacement in [
        ("continuation", "stepId", "verify"),
        ("invocation", "continuationId", rows["verify-continuation"][0]["id"]),
        ("attempt", "invocationId", rows["verify-invocation"][0]["id"]),
    ]:
        row, line = rows[f"capture-{child}"]
        sha, token, _ = exact(row, projection({**json.loads(line), field: replacement}))
        assert sha != row["sha256"] and token != row["id"], child
    print("identity-01 label refusals and exact cross-step controls")


def grammar():
    controls = b"".join(b"\\u%04X" % i for i in range(32))
    escaped = (
        br"\u0000\u0001\u0002\u0003\u0004\u0005\u0006\u0007\b\t\n\u000b\f\r\u000e\u000f"
        br"\u0010\u0011\u0012\u0013\u0014\u0015\u0016\u0017\u0018\u0019\u001a\u001b\u001c\u001d\u001e\u001f"
    )
    positives = [
        (b'"' + controls + b'"', b'"' + escaped + b'"'),
        (b"\t\n[ false, null, true, {}, [] ]\r ", b"[false,null,true,{},[]]"),
        (br'"\/\\\""', br'"/\\\""'),
        (br'"\uFEFF\udbff\udFff\u2029"', '"\ufeff\U0010ffff\u2029"'.encode()),
        (br'{"\u0065\u0301":1,"\u00e9":2}', '{"e\u0301":1,"é":2}'.encode()),
        (br'{"b":{"01":0,"0":1},"a":[2,1]}', b'{"a":[2,1],"b":{"0":1,"01":0}}'),
    ]
    for i, (raw, expected) in enumerate(positives):
        assert run(f"text-{i}", raw) == expected, i
    bad = [
        b"", b"\t\r\n ", b"true false", b"null\0", b"\x0b1", b"[0,\x0c1]",
        b"nul", b"True", b"fals", b"undefined", b"[1 2]", b"[1,]", b"[,1]",
        b'{"key":}', b'{1:2}', b'{"x":1,}', b'{"a":1 "b":2}', b'{"x"0}',
        b'"\t"', b'"a\x00"', b'"', b'"\\', br'"\v"', br'"\u12x4"', br'"\u123"',
        br'"\ud800\u0061"', br'"\udfff\ud800"', br'{"\uDABC":0}', br'{"\uDD00":0}',
        br'[{"a":1,"\u0061":2}]', br'{"x":{"\u0000":0,"\u0000":1}}',
        b'"\x80"', b'"\xc0\xaf"', b'"\xe0\x80\x80"', b'"\xed\xa0\x80"',
        b'"\xf4\x90\x80\x80"', b'"\xf0\x90\x80"', b'{"\xff":0}', b'[\xef\xbb\xbf0]',
        b'"' + b"x" * 256 + b'\xc3("',
    ]
    for i, raw in enumerate(bad):
        run(f"grammar-{i}", raw, status=2)
    print(f"grammar: {len(positives)} canonical, {len(bad)} refused")


def keys():
    def object_bytes(names):
        return b"{" + b",".join(b'"' + k.encode() + b'":0' for k in names) + b"}"

    ordered = [
        "0", "2", "10", "4294967294", "", "-1", "00", "01", "1e2", "4294967295",
        "4294967296", "99999999999", "a", "a\ud7ff", "a\U00010000", "a\U0010ffff",
        "a\ue000", "a\uffff", "\ud7ff", "\U00010000", "\U00100000", "\ue000", "\uffff",
    ]
    assert run("index/UTF-16", object_bytes(reversed(ordered))) == object_bytes(ordered)
    # Cross the small-vector sort path, including a duplicate at opposite ends.
    many = [str(i) for i in range(16384)]
    assert run("wide", object_bytes(reversed(many))) == object_bytes(many)
    run("wide duplicate", object_bytes([*many, many[0]]), status=2)
    print("keys: array indices, UTF-16 boundaries, 16384 members and duplicate")


def numbers():
    # Fixed decimal expectations, no conversion through the driver's floats.
    positive = [
        ("0.000e-123456789012345678901", "0"),
        ("1.0", "1"),
        ("-10.01000E+0002", "-1001"),
        ("100000000000000000000000000e-27", "0.1"),
        ("1E-6", "0.000001"),
        ("-1.000e-7", "-1e-7"),
        ("0.000000123456789", "1.23456789e-7"),
        ("10e-324", "1e-323"),
        ("-5e-324", "-5e-324"),
        ("2.2250738585072014e-308", "2.2250738585072014e-308"),
        ("1.0000000000000002", "1.0000000000000002"),
        ("1.23456789012345670", "1.2345678901234567"),
        # At 2^-24 only the upper 16-digit candidate rounds back.
        ("5.960464477539063e-8", "5.960464477539063e-8"),
        ("1e15", "1000000000000000"),
        # Shortest-decimal ties: even is lower for .25 and higher for .75.
        ("1000000000000000.2", "1000000000000000.2"),
        ("1000000000000000.8", "1000000000000000.8"),
        ("4503599627370495.5", "4503599627370495.5"),
    ]
    for sign in ("", "-"):
        for n in (2**53 - 2, 2**53 - 1):
            positive.append((f"{sign}{n}0e-1", f"{sign}{n}"))
    for raw, expected in positive:
        assert run(raw, raw.encode()) == expected.encode(), raw
    negative = [
        "+1", "-", "01", "-01", ".5", "-.1", "1.", "1.e5", "1e", "1e+", "1e-",
        "1e+-2", "1E1e1", "0x10", "NaN", "Infinity", "-Infinity", "-0.00e-999",
        "1e20", "1e21", "-1e21", "1e9999999999999999999", "1e-9999999999999999",
        "1e-324", "4e-324", "4.9406564584124654e-324", "0.10000000000000001",
        "0.1000000000000000055511151231257827021181583404541015625",
        "5.9604644775390625e-8",
        "1000000000000000.25", "1000000000000000.3",
        "1000000000000000.75", "1000000000000000.7",
        "333333333.33333329", "4503599627370495.25", "9007199254740991.1",
        "9.007199254740992e15", "-9007199254740992", "9007199254740993",
    ]
    for raw in negative:
        run(raw, raw.encode(), status=2)
    zeros = b"0" * (LIMIT - 16)
    assert run("padded exponent", b"1e+" + zeros + b"1") == b"10"
    assert run("cancelled exponent", b"1" + zeros + b"e-" + str(len(zeros)).encode()) == b"1"
    run("hidden precision", b"0.1" + zeros + b"1", status=2)
    print(f"numbers: {len(positive)} canonical, {len(negative)} refused, 3 long tokens")


def boundaries():
    for mode, limit in [("authored", 64), ("document", 128)]:
        for n in (limit - 1, limit, limit + 1):
            data = b"[" * n + b"0" + b"]" * n
            status = 0 if n <= limit else (3 if mode == "authored" else 2)
            assert run(f"{mode}-{n}", data, mode, status=status) == (
                b"" if status else data
            )
            obj = b'{"x":' * n + b"0" + b"}" * n
            assert run(f"{mode}-object-{n}", obj, mode, status=status) == (
                b"" if status else obj
            )
            if mode == "authored":
                envelope = b'{"value":' + data + b"}"
                assert run(f"select-{n}", envelope, "select", status=status) == (
                    b"" if status else envelope
                )
                for prefix, suffix in [(b"[0,", b"]"), (b'{"a":0,"b":', b"}")]:
                    later = prefix + data[1:-1] + suffix
                    assert run(f"sibling-{n}", later, mode, status=status) == (
                        b"" if status else later
                    )
    for n in (LIMIT - 1, LIMIT, LIMIT + 1):
        data = b'"' + b"x" * (n - 2) + b'"'
        assert run(f"bytes-{n}", data, status=2 if n > LIMIT else 0) == (
            b"" if n > LIMIT else data
        )
        pad = b"0" + b" " * (n - 1)
        assert run(f"padded-{n}", pad, status=2 if n > LIMIT else 0) == (
            b"" if n > LIMIT else b"0"
        )
    run("bytes not characters", b'"' + "é".encode() + b"x" * (LIMIT - 3) + b'"', status=2)
    # Maximum input and output are different budgets.
    count = (LIMIT - 1) // 5
    compact = b"[" + b",".join([b"1e15"] * count) + b"]"
    expanded = b"[" + b",".join([b"1000000000000000"] * count) + b"]"
    assert len(compact) == LIMIT and run("expanded numbers", compact) == expanded
    print(
        "codec-01 authored 63/64/65, document 127/128/129, "
        f"raw bytes {LIMIT-1}/{LIMIT}/{LIMIT+1}, expanded={len(expanded)}"
    )


def construction():
    for size in (4 * LIMIT - 1, 4 * LIMIT, 4 * LIMIT + 1):
        # The last byte is the closing quote, not another payload byte.
        status = 5 if size > 4 * LIMIT else 0
        encoded = run(f"built-{size}", b"null", "string", str(size - 2), status=status)
        assert encoded == (b"" if status else b'"' + b"x" * (size - 2) + b'"')
    print("constructed strings: 4194303/4194304 accepted, 4194305 refused")
    wrapped = run("built object", b'[0,{"k":"v"}]', "wrap", "z", "a")
    assert wrapped == b'{"a":null,"z":[0,{"k":"v"}]}'
    run("built duplicate", b"0", "wrap", "same", "same", status=5)
    full = b"[" * 128 + b"0" + b"]" * 128
    run("built over-depth", full, "wrap", "z", "a", status=5)
    assert run("built subnormal", b"0", "bits", "1") == b"5e-324"
    assert run("built 2^-24", b"0", "bits", str(0x3E70000000000000)) == b"5.960464477539063e-8"
    for name, bits in [
        ("negative zero", 0x8000000000000000),
        ("positive infinity", 0x7FF0000000000000),
        ("negative infinity", 0xFFF0000000000000),
        ("NaN", 0x7FF8000000000001),
        ("unsafe integer", 0x4340000000000000),
    ]:
        run(name, b"0", "bits", str(bits), status=5)
    print("constructed values: decoded subtree, duplicate keys, depth, binary64 controls")


if __name__ == "__main__":
    check_case_bundle()
    identity_controls(vectors())
    grammar()
    keys()
    numbers()
    boundaries()
    construction()
