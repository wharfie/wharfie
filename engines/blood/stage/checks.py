"""External Linux proof for the Blood stage library. No SDK or engine imports."""

from base64 import urlsafe_b64encode
from copy import deepcopy
from hashlib import sha256
import json
import os
from pathlib import Path
from select import select
import subprocess
import sys
from tempfile import TemporaryDirectory


PROBE, CONTRACT = map(Path, sys.argv[1:])
VECTORS = CONTRACT / "vectors"
PIN = "WHARFIE_PORTABLE_DESCRIPTOR_SHA256"
PATH = "WHARFIE_PORTABLE_DESCRIPTOR"
LIMIT = 1_048_576
FILE_LIMIT = 268_435_456
SAFE = 9_007_199_254_740_991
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
    return triple(d["revisionScheme"], "wrv1", projection(d))


def projection(d):
    return encode(dict(kind="portableRevision", schemaVersion=1, contract=d["contract"],
                       descriptorVersion=d["descriptorVersion"], engine=d["engine"], inputs=d["inputs"]))


def measure(data):
    return dict(bytes=len(data), sha256=sha256(data).hexdigest())


def source_locks():
    # Target-free inputs of this consumer and inert fixture, separate from
    # the two actual ELF measurements. No expected answers in either build.
    stage = Path("engines/blood/stage")
    codec = stage.parent / "codec/lib"
    tools = Path("experiments/blood-runtime/toolchain")

    def lock(files):
        doc = {p.as_posix(): measure(p.read_bytes()) for p in files if p.is_file()}
        assert doc
        return sha256(encode(doc)).hexdigest()

    return dict(algorithm="sha256", source=lock((stage / "fixture").iterdir()),
                dependencies=lock([stage / "workspace.blood", *tools.iterdir()]),
                runtime=lock([*codec.iterdir(), *(stage / "lib").iterdir(), *(stage / "probe").iterdir()]),
                loader=lock([stage / "lib/bridge.c", stage / "lib/files.blood"]))


def put(path, data, mode):
    path.unlink(missing_ok=True)
    path.write_bytes(data)
    path.chmod(mode)


def invoke(label, program, args, env, data=b"", error=None, trace=False):
    cmd = [program, *args]
    if trace:
        log = program.parent.parent / "trace"
        cmd = ["/usr/bin/strace", "-qq", "-f", "-s", "4096", "-e", "trace=%file,%process",
               "-o", log, *cmd]
    p = subprocess.run(cmd, input=data, env=env, capture_output=True, timeout=45)
    expected = (STATUS[error], (error + "\n").encode()) if error else (0, b"")
    assert (p.returncode, p.stderr) == expected, (label, p.returncode, error, len(p.stderr))
    assert not error or not p.stdout, label
    if trace:
        calls = log.read_bytes()
        assert calls.count(b"execve(") == 1 and b"execveat(" not in calls, label
        assert b"empty-store" not in calls and b"private-input" not in calls, label
        assert b"O_CREAT" not in calls and b"O_RDWR" not in calls and b"O_WRONLY" not in calls, label
        log.unlink()
    return p.stdout


def frame(raw):
    return len(raw).to_bytes(4, "big") + raw


def offline(args, raw, expected, status=0):
    p = subprocess.run([PROBE, *args], input=frame(raw), env={}, capture_output=True, timeout=10)
    assert p.returncode == status and not p.stderr, (args, p.returncode, status, len(p.stderr))
    assert p.stdout == (frame(expected) if expected else b""), (args, len(raw), len(p.stdout))


class Fixture:
    def __init__(self, root):
        self.folder = root / "stage"
        self.folder.mkdir(0o700)
        self.engine = self.folder / "engine"
        self.handler = self.folder / "handler"
        self.file = self.folder / "descriptor.json"
        self.program = PROBE.read_bytes()
        self.app = PROBE.with_name("fixture").read_bytes()
        assert self.app != self.program and self.app.startswith(b"\x7fELF")
        self.store = root / "empty-store"
        self.store.mkdir(0o700)
        self.descriptor = json.loads((CONTRACT / "descriptor.json").read_bytes())
        self.descriptor.update(engine="blood", inputs=source_locks(), payloads=dict(
            engine=measure(self.program), handler=measure(self.app)))
        self.raw = encode(self.descriptor)
        self.pin = sha256(self.raw).hexdigest()
        put(self.engine, self.program, 0o500)
        put(self.handler, self.app, 0o500)

    def stage(self, raw):
        env = {PATH: str(self.file), PIN: sha256(raw).hexdigest(), "WHARFIE_DATA_ROOT": str(self.store)}
        put(self.file, raw, 0o400)
        return env

    def check(self, label, raw, error=None, expected=None, trace=False):
        out = invoke(label, self.engine, ["load"], self.stage(raw), error=error, trace=trace)
        if not error:
            token = expected or revision(json.loads(raw))["id"]
            assert out == (token + "\n").encode(), label
        assert not any(self.store.iterdir())


def chain(d, workflow="check", name="check"):
    # Build parents independently in Python; no Blood output feeds another
    # expectation or another input. Numeric and escape rows use fixed bytes.
    app = d["contract"]["appId"]
    definition = d["contract"]["workflows"][workflow]
    rows = [revision(d)]

    def add(domain, prefix, **value):
        row = triple("wharfie:" + domain, prefix, encode(value))
        rows.append(row)
        return row["id"]

    plan = add("workflow-plan:v1", "wfp", appId=app, definition=definition, workflowId=workflow,
               kind="workflowPlan", revisionId=rows[0]["id"], schemaVersion=1)
    run = add("workflow-run:v1", "wfr", appId=app, idempotencyKey=name)
    for i, step in enumerate(definition["steps"]):
        key = dict(stepIndex=i, stepId=step["id"], runId=run)
        continuation = add("workflow-continuation:v1", "wfc", planId=plan, **key)
        if step["kind"] == "timer":
            add("workflow-timer:v1", "wft", planId=plan, **key)
        else:
            invocation = add("workflow-invocation:v1", "wfi", activityId=step["activity"],
                             continuationId=continuation, **key)
            add("execution-ledger-attempt:v10", "wla", generation=1, invocationId=invocation, runId=run)
    return rows


def identities(f, recipe, lines):
    base = (CONTRACT / "descriptor.json").read_bytes()
    d = json.loads(base)
    for key in ("source", "runtime", "dependencies", "loader"):
        assert d["inputs"][key] == sha256((key + "\n").encode()).hexdigest()
    for key in ("handler", "engine"):
        assert d["payloads"][key] == measure((key + "\n").encode())
    answers = json.loads((VECTORS / "ids.json").read_bytes())
    assert answers["algorithm"] == "sha256" and answers["separatorHex"] == "00"
    fixed = []
    for vector, line in zip(answers["vectors"], lines, strict=True):
        item = triple(vector["domain"], vector["id"].partition("_")[0], line)
        assert vector["sha256"] == item["sha256"] and vector["id"] == item["id"]
        fixed.append(item)
    assert chain(d) == fixed[:11] and len(fixed) == 13
    offline(["identity-rows", "fixed-vectors"], base, encode(fixed))
    print("identity-01 fixed: all 13 exact canonical bytes, SHA-256 and ID triples", flush=True)

    def compare(trial, subject, changed):
        rows = chain(subject) + fixed[11:]
        for field in ("canonicalHex", "sha256", "id"):
            assert [i for i, (a, b) in enumerate(zip(rows, fixed, strict=True), 1)
                    if a[field] != b[field]] == changed, (trial, field)
        offline(["identity-rows", trial], encode(subject), encode(rows))
        print(f"identity-01 {trial}: 13 exact triples, {len(changed)} changed", flush=True)

    for key, change in recipe["changes"].items():
        subject = deepcopy(d)
        if key == "engine":
            subject["engine"] = change["engine"]
        elif key == "delay":
            subject["contract"]["workflows"]["check"]["steps"][change["stepIndex"]]["delayMs"] = change["delayMs"]
        else:
            subject["inputs"][key] = sha256(change["lockUtf8"].encode()).hexdigest()
        compare(key, subject, recipe["changedRows"])

    signing = recipe["signing"]
    signed = deepcopy(d)
    before, after = [measure(signing[field].encode()) for field in ("beforeUtf8", "afterUtf8")]
    assert signed["payloads"][signing["payload"]] == before and before != after
    signed["payloads"][signing["payload"]] = after
    compare("signing", signed, [])

    # Prove the identical three substitutions from synthetic AND real
    # anchors. The changed row must not contaminate its unmodified children.
    env = f.stage(f.raw)
    real = chain(f.descriptor) + fixed[11:]
    assert invoke("real", f.engine, ["stage-rows", "fixed-vectors"], env) == frame(encode(real))
    for trial, spec in recipe["links"].items():
        for original in (fixed, real):
            rows = original.copy()
            i = spec["row"] - 1
            preimage = json.loads(bytes.fromhex(original[i]["canonicalHex"]))
            raw = encode(dict(preimage, **spec["replace"]))
            rows[i] = triple(spec["domain"], spec["prefix"], raw)
            assert rows[i]["id"] != original[i]["id"] and rows[i]["sha256"] != original[i]["sha256"]
            if original is fixed:
                offline(["identity-rows", trial], base, encode(rows))
            else:
                assert invoke(trial, f.engine, ["stage-rows", trial], env) == frame(encode(rows)), trial
        print(f"identity-01 {trial}: exact isolated substitution on synthetic and real parents", flush=True)

    covered = {"fixed-vectors", "signing", *recipe["changes"], *recipe["links"]}
    assert covered == set(TRIALS["identity-01"]["instrumented"])
    for g in (1, 2, SAFE - 1, SAFE):
        expected = triple("wharfie:execution-ledger-attempt:v10", "wla",
                          encode(dict(generation=g, invocationId=real[4]["id"], runId=real[2]["id"])))
        assert invoke("generation", f.engine, ["attempt", "0", str(g)], env) == encode(expected)
    for i, g in [(0, 0), (0, SAFE + 1), (1, 1), (3, 1)]:
        invoke("invalid attempt", f.engine, ["attempt", str(i), str(g)], env, error="INTEGRITY")


def literal(d):
    subject = deepcopy(d)
    subject["contract"]["workflows"]["check"]["steps"][0]["input"] = dict(kind="literal", value=None)
    return subject


def replace_null(template, data):
    assert template.count(b"null") == 1
    return template.replace(b"null", data)


def codec_controls(f, recipe, lines):
    d = literal(f.descriptor)
    template = encode(d)
    covered = set()
    for trial, number in recipe["canonical"]["lines"].items():
        cases = [((VECTORS / f"{trial}.raw").read_bytes(), lines[number - 1])]
        if trial == "order-equivalent":
            extra = recipe[trial]["extraLiteral"]
            cases.append((extra["inputUtf8"].encode(), extra["canonicalUtf8"].encode()))
        for raw, canonical in cases:
            offline(["canonical"], raw, canonical)
            data = replace_null(template, raw)
            rev = triple(d["revisionScheme"], "wrv1", replace_null(projection(d), canonical))
            f.check(trial, data, expected=rev["id"])
        covered.add(trial)
    rejects = sorted((VECTORS / "reject").iterdir())
    assert len(rejects) == 14
    for path in rejects:
        raw = path.read_bytes()
        offline(["canonical"], raw, None, 2)
        f.check(path.stem, replace_null(template, raw), "DESCRIPTOR")
        covered.add(path.stem)
    f.check("bom at start", b"\xef\xbb\xbf" + f.raw, "DESCRIPTOR")
    # A valid canonical real stage followed by a second value. Pin the
    # concatenation, not just its valid prefix. Exercise both decoder paths.
    f.check("valid", f.raw, trace=True)
    offline(["canonical"], f.raw, f.raw)
    suffix = bytes.fromhex(recipe["trailing"]["extraDocument"]["suffixHex"])
    assert suffix == b"[]"
    f.check("matched trailing document", f.raw + suffix, "DESCRIPTOR", trace=True)
    offline(["canonical"], f.raw + suffix, None, 2)
    for n in (63, 64, 65):
        data = b"[" * n + b"0" + b"]" * n
        f.check(f"authored-{n}", replace_null(template, data), "DESCRIPTOR" if n > 64 else None)
        covered.add(f"authored-{n}")
    assert covered == set(TRIALS["codec-01"]["both"])
    for n in (127, 128, 129):
        offline(["decode"], b"[" * n + b"0" + b"]" * n, None, 2 if n > 128 else 0)
    for n in (LIMIT - 1, LIMIT, LIMIT + 1):
        data = b'"' + b"x" * (n - 2) + b'"'
        offline(["canonical"], data, data if n <= LIMIT else None, 2 if n > LIMIT else 0)
        f.check(f"descriptor-{n}", f.raw.ljust(n), "DESCRIPTOR" if n > LIMIT else None)
    f.check("empty", b"", "DESCRIPTOR")
    print("codec-01: 4 raw + embedded positives, 14 paired refusals, matched [] suffix, "
          "authored 63/64/65, document 127/128/129, descriptor/frame byte limits", flush=True)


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
    TRIALS = json.loads((CONTRACT / "trials.json").read_bytes())["cases"]
    probes = json.loads((CONTRACT / "schedules.json").read_bytes())["probes"]
    *canonical_lines, tail = (VECTORS / "canonical.raw").read_bytes().split(b"\n")
    assert not tail
    with TemporaryDirectory() as temp:
        fixture = Fixture(Path(temp))
        admissions(fixture)
        identities(fixture, probes["identity-01"], canonical_lines)
        codec_controls(fixture, probes["codec-01"], canonical_lines)
