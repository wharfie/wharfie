"""Hosted external checks. Only the Blood process decodes test inputs."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys


PROBE, CONTRACT = map(Path, sys.argv[1:])
VECTORS = CONTRACT / "vectors"
LIMIT = 1_048_576
CASE_BUNDLE_SHA256 = "5384121a3f2174a01194f8992d95da078f3e5ef7fd4575d0ea67d82b488e41ff"


def check_case_bundle():
    registry = json.loads((CONTRACT / "profiles.json").read_bytes())
    members = [CONTRACT / name for name in registry["suiteFiles"]]
    members.extend(p for p in VECTORS.rglob("*") if p.is_file())
    digest = hashlib.sha256()
    for path in sorted(members, key=lambda p: p.as_posix().encode()):
        data = path.read_bytes()
        digest.update(path.relative_to(CONTRACT).as_posix().encode() + b"\0")
        digest.update(str(len(data)).encode() + b"\0" + data)
    assert len(members) == 30 and digest.hexdigest() == CASE_BUNDLE_SHA256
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
    for file, name in [("order", "codec"), ("escapes", "escapes")]:
        row, line = rows[name]
        data = (VECTORS / f"{file}.raw").read_bytes()
        assert identity(row, data) == (row["sha256"], row["id"], line), file
        wrapped = b'{"value":' + data + b"}"
        assert run(file, wrapped, "select") == b'{"value":' + line + b"}"
    rejects = sorted((VECTORS / "reject").iterdir())
    assert len(rejects) == 13
    for path in rejects:
        raw = path.read_bytes()
        run(path.name, raw, status=2)
        run(path.name, b'{"value":' + raw + b"}", "select", status=2)
    print("codec-01 raw + nested: order, escapes; decode refusals:", *(p.stem for p in rejects))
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
    for label in ("domain", "prefix"):
        run(label, b'"ab"', label)
        run(f"NUL in {label}", br'"a\u0000b"', label, status=4)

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
        changed(
            f"capture-{child}",
            rows[f"capture-{parent}"][0]["id"].encode(),
            rows[f"verify-{parent}"][0]["id"].encode(),
        )
    print("identity-01 six raw locks; links, domain/prefix, revision, sibling and generation controls")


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
