"""External Linux proof for the Blood stage library. No SDK or engine imports."""

from base64 import urlsafe_b64encode
from contextlib import contextmanager
from copy import deepcopy
import ctypes
from hashlib import file_digest, sha256
import json
import os
from pathlib import Path
import re
from select import select
import shutil
import stat
import struct
import subprocess
import sys
from tempfile import TemporaryDirectory, TemporaryFile


PROBE, CONTRACT = map(Path, sys.argv[1:])
VECTORS = CONTRACT / "vectors"
PIN = "WHARFIE_PORTABLE_DESCRIPTOR_SHA256"
PATH = "WHARFIE_PORTABLE_DESCRIPTOR"
LIMIT = 1_048_576
FILE_LIMIT = 268_435_456
SAFE = 9_007_199_254_740_991
CASE_BUNDLE_SHA256 = "fafa8ebb54b82c6684818b66de33d005d9ebd6c37cef503826dda741b0fca6bf"
BLOOD_SOURCE = "c28f09053cb2fdabfd3bd6ee6aa8222ad3614309"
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


def omit_remeasure(raw):
    # Build a separate negative consumer with just these calls removed.
    for call in (b'    remeasure(dir, c"descriptor.json", false, s.descriptor, s.pin)?\n',
                 b'    remeasure(dir, c"engine", true, s.program, s.snapshot.program.digest)?\n'):
        assert raw.count(call) == 1
        raw = raw.replace(call, b"")
    return raw


def source_locks(workspace=PROBE.parent / "stage", *, omitted=False):
    # Bind logical sources to the files actually archived for the build.
    # The verified compiler, host, build flags and two ELFs are physical
    # evidence, not inputs to the portable revision.
    stage = Path("engines/blood/stage")
    codec = stage.parent / "codec/lib"

    def lock(files, **logical):
        records = {}
        for p in files:
            name = Path("codec") / p.relative_to(codec) if p.is_relative_to(codec) else p.relative_to(stage)
            raw = p.read_bytes()
            if omitted and name == Path("lib/files.blood"):
                raw = omit_remeasure(raw)
            assert (workspace / name).read_bytes() == raw
            records[name.as_posix()] = measure(raw)
        assert records
        return encode(dict(files=records, **logical))

    documents = dict(
        source=lock([stage / "fixture/main.blood"]),
        dependencies=lock([stage / "workspace.blood", stage / "fixture/package.blood",
                           stage / "probe/package.blood", codec / "package.blood"],
                          bloodSource=BLOOD_SOURCE),
        runtime=lock([*codec.glob("*.blood"), *stage.glob("lib/*.blood"), *stage.glob("probe/*.blood")]),
        loader=lock([stage / "lib/bridge.c", stage / "lib/files.blood", stage / "lib/package.blood"]))
    return documents, dict(algorithm="sha256", **{k: sha256(v).hexdigest() for k, v in documents.items()})


def retain(name, documents, raw):
    # Keep the bytes actually hashed. The descriptor binds all four to
    # the two measured ELFs; workflow metadata stays outside the revision.
    folder = EVIDENCE / name
    folder.mkdir()
    assert set(documents) == {"source", "dependencies", "runtime", "loader"}
    for role, data in {**documents, "descriptor": raw}.items():
        (folder / f"{role}.json").write_bytes(data)
    descriptor = (folder / "descriptor.json").read_bytes()
    assert descriptor == raw
    pins = json.loads(descriptor)["inputs"]
    for role, data in documents.items():
        stored = (folder / f"{role}.json").read_bytes()
        assert stored == data and sha256(stored).hexdigest() == pins[role]
    print(f"{name} descriptor={sha256(descriptor).hexdigest()} inputs={encode(pins).decode()}", flush=True)


def put(path, data, mode):
    path.unlink(missing_ok=True)
    path.write_bytes(data)
    path.chmod(mode)
    assert path.read_bytes() == data


@contextmanager
def verified_program(path, *, image=None):
    # Compare against the build captured BEFORE staging, never against the
    # descriptor under test. Execute this exact open inode via the driver's
    # fd, not a second lookup of the name. No fd inherited by the consumer.
    if image is None:
        image = PROGRAM
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    with os.fdopen(fd, "rb") as src:
        info = os.fstat(fd)
        if (info.st_mode != (stat.S_IFREG | 0o500) or info.st_uid != os.geteuid() or
                info.st_nlink != 1 or info.st_size != len(image) or
                src.read(len(image) + 1) != image or
                os.fstat(fd).st_ctime_ns != info.st_ctime_ns or
                not os.path.samestat(path.lstat(), info)):
            raise ValueError("untrusted probe image")
        yield f"/proc/{os.getpid()}/fd/{fd}"


def invoke(label, program, args, env, data=b"", error=None, trace=False, metadata_only=None, tracer=()):
    trace = trace or metadata_only is not None
    with verified_program(program) as executable:
        cmd = [*tracer, executable, *args]
        if trace:
            log = Path(env["WHARFIE_DATA_ROOT"]).parent / "trace"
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
        if metadata_only is not None:
            # A permission error could mask a missing owner check. Even
            # readable wrong modes must stop at a successful metadata open.
            directory = metadata_only == Path(env[PATH]).parent
            quoted = b'"' + os.fsencode(metadata_only if directory else metadata_only.name) + b'"'
            opens = [line for line in calls.splitlines()
                     if b"openat(" in line or b"openat2(" in line or b"open(" in line]
            # Require the last open of ANY name, including /proc/self/fd/N.
            assert [line for line in opens if quoted in line] == [opens[-1]], label
            assert b"O_PATH" in opens[-1] and opens[-1].split()[-1].isdigit(), label
            assert not directory or b'"descriptor.json"' not in calls, label
        log.unlink()
    return p.stdout


def frame(raw):
    return len(raw).to_bytes(4, "big") + raw


def offline(args, raw, expected, status=0):
    offline_wire(args, frame(raw), expected, status)


def offline_wire(args, raw, expected, status):
    with verified_program(PROBE) as executable:
        p = subprocess.run([executable, *args], input=raw, env={}, capture_output=True, timeout=10)
    assert p.returncode == status and not p.stderr, (args, p.returncode, status, len(p.stderr))
    assert p.stdout == (frame(expected) if expected else b""), (args, len(raw), len(p.stdout))


class Fixture:
    def __init__(self, root):
        self.folder = root / "stage"
        self.folder.mkdir(0o700)
        self.engine = self.folder / "engine"
        self.handler = self.folder / "handler"
        self.file = self.folder / "descriptor.json"
        self.program = PROGRAM
        self.app = PROBE.with_name("fixture").read_bytes()
        assert self.app != self.program and self.app.startswith(b"\x7fELF")
        self.store = root / "empty-store"
        self.store.mkdir(0o700)
        self.descriptor = json.loads((CONTRACT / "descriptor.json").read_bytes())
        documents, inputs = source_locks()
        self.descriptor.update(engine="blood", inputs=inputs, payloads=dict(
            engine=measure(self.program), handler=measure(self.app)))
        self.raw = encode(self.descriptor)
        retain("ordinary", documents, self.raw)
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
    for edit in ("timer", "sibling", "foreign", "foreign-target", "delay", "disguised-timer", "continuation",
                 "preimage", "digest", "id", "step", "activity"):
        invoke(edit, f.engine, ["edit-activation", edit], env, error="INTEGRITY")
    print("attempt: 12 activation substitutions including target alone and delay alone refused with INTEGRITY",
          flush=True)
    alternate = literal(f.descriptor)
    alternate["contract"]["appId"] = "substitute"
    alternate["engine"] = "rust"
    assert alternate["contract"]["appId"] != f.descriptor["contract"]["appId"]
    for edit in ("app", "engine", "preimage", "digest", "id", "revision", "all"):
        invoke(edit, f.engine, ["edit-parent", edit, "workflow"], env, encode(alternate), error="INTEGRITY")
    # Keep app and run name independent of the changed plan. The alternate
    # definition selects null instead of the complete workflow input.
    for edit in ("plan", "plan-preimage", "plan-digest", "plan-id", "run", "run-preimage",
                 "run-digest", "run-id", "count", "definition", "all"):
        for operation in ("activate", "select"):
            invoke(edit, f.engine, ["edit-parent", edit, operation], env,
                   encode(literal(f.descriptor)), error="INTEGRITY")
    # Isolate the original plan ID: a valid plan for a different revision
    # with identical definition, app, step count and run. Only the plan moves.
    runtime = deepcopy(f.descriptor)
    runtime["inputs"]["runtime"] = sha256(b"different runtime\n").hexdigest()
    changed = chain(runtime)
    assert changed[1] != real[1] and changed[2] == real[2]
    # Keep the canonical length unchanged to exercise the byte comparison.
    delay = deepcopy(f.descriptor)
    delay["contract"]["workflows"]["check"]["steps"][1]["delayMs"] = 2001
    original = encode(f.descriptor["contract"]["workflows"]["check"])
    alternate = encode(delay["contract"]["workflows"]["check"])
    assert original != alternate and len(original) == len(alternate)
    for edit, subject in (("plan", runtime), ("definition", delay)):
        for operation in ("activate", "select"):
            invoke(edit, f.engine, ["edit-parent", edit, operation], env, encode(subject), error="INTEGRITY")
    assert invoke("original", f.engine, ["stage-rows", "fixed-vectors"], env) == frame(encode(real))
    print("parents: 7 declaration and 26 workflow substitutions refused with INTEGRITY; original unchanged",
          flush=True)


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
    # Keep a legal JSON body on both sides of each individual framing error.
    # A decoder that discards the prefix would accept the extra whitespace.
    for args, raw, expected in [(["canonical"], b"0", b"0"), (["decode"], b"0", None),
                                (["identity-rows", "fixed-vectors"], f.raw,
                                 encode(chain(f.descriptor) + [
                                     triple("wharfie:codec-vector:v1", "wcv", line)
                                     for line in lines[-2:]]))]:
        offline(args, raw + b" ", expected)
        for malformed in (b"", b"\0\0\0", bytes(4), bytes(4) + raw,
                          (len(raw)+1).to_bytes(4, "big") + raw,
                          (LIMIT+1).to_bytes(4, "big") + raw,
                          frame(raw) + b" ", frame(raw) + frame(raw)):
            offline_wire(args, malformed, None, 2)
    print("offline: valid interior whitespace, 24 malformed lengths and EOF refusals", flush=True)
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
    # Keep all three requests well below the input cap. Each 1e15 plus
    # comma expands to 17 bytes, so only the final number crosses the cap.
    for exponent, n in zip((12, 13, 14), (LIMIT - 1, LIMIT, LIMIT + 1), strict=True):
        raw = b"[" + b"1e15," * 61_680 + f"1e{exponent}]".encode()
        canonical = b"[" + b"1000000000000000," * 61_680 + b"1" + b"0" * exponent + b"]"
        assert len(raw) < LIMIT and len(canonical) == n
        offline(["decode"], raw, None)
        offline(["canonical"], raw, canonical if n <= LIMIT else None, 2 if n > LIMIT else 0)
    f.check("empty", b"", "DESCRIPTOR")
    print("codec-01: 4 raw + embedded positives, 14 paired refusals, matched [] suffix, "
          "authored 63/64/65, document 127/128/129, descriptor/frame byte limits, "
          "independent canonical replies 1048575/1048576/1048577", flush=True)


STEPS = "contract.workflows.check.steps"
DELETE = object()


def mutate(original, *changes):
    d = deepcopy(original)
    for path, value in changes:
        *parts, last = path.split(".")
        target = d
        for key in parts:
            target = target[int(key)] if isinstance(target, list) else target[key]
        if value is DELETE:
            del target[last]
        else:
            target[last] = value
    return d


def declarations(f, recipe):
    tested = set()

    def trial(label, data, error=None):
        assert label not in tested
        f.check(label, data, error, trace=True)
        tested.add(label)

    trial("valid", f.raw)
    trial("matched-malformed", (VECTORS / "reject/duplicate.raw").read_bytes(), "DESCRIPTOR")
    c = "contract."
    caps = c + "capabilities"
    denied = ["linear", "signals", "unsafe-activity"]
    duplicate = (STEPS + ".2.id", "capture")
    cases = {
        "descriptor-version": [("descriptorVersion", 2)],
        "operator-version": [(c + "operatorVersion", 2)],
        "process-version": [(c + "processVersion", 2)],
        "protocol-version": [(c + "protocolVersion", 2)],
        "workloads": [(c + "workloads", [])],
        "invalid-profile": [(c + "profile", None)],
        "duplicate-capability": [(caps, ["linear", "timer", "unsafe-activity", "timer"])],
        "profile-and-workloads": [(c + "profile", "local.v1"), (c + "workloads", [])],
        "capability-and-duplicate-step": [(caps, denied), duplicate],
        "mapper-role": [(c + "roles.mapper", "engine")],
        "prefix": [(c + "interpreterPrefix", ["python"])],
        "missing-digest": [("payloads.handler.sha256", DELETE)],
        "duplicate-step": [duplicate],
        "zero-delay": [(STEPS + ".1.delayMs", 0)],
        "self-selector": [(STEPS + ".2.input.step", "verify")],
        "forward-selector": [(STEPS + ".0.input", dict(kind="step-output", step="verify"))],
        "unknown-activity": [(STEPS + ".2.activity", "other")],
    }
    for label, delta in recipe["contract"].items():
        cases[label] = [(c + k, v) for k, v in delta.items()]
    for label, changes in cases.items():
        trial(label, encode(mutate(f.descriptor, *changes)), "DESCRIPTOR")
    for label, change in {
        "profile": (c + "profile", "local.v1"),
        "replace-capability": (caps, denied),
        "extra-capability": (caps, ["linear", "timer", "unsafe-activity", "signals"]),
    }.items():
        trial(label, encode(mutate(f.descriptor, change)), "UNSUPPORTED")
    for n in (63, 64, 65):
        steps = [dict(id=f"s{i}", kind="timer", delayMs=1) for i in range(n)]
        trial(f"steps-{n}", encode(mutate(f.descriptor, (STEPS, steps))), "DESCRIPTOR" if n > 64 else None)
        if n == 64:
            invoke("timer entry", f.engine, ["request", "check", "check"], f.stage(
                encode(mutate(f.descriptor, (STEPS, steps)))), b'{"path":"/x"}', "UNSUPPORTED")

    # Isolate the content check (same length and mode) from the size check.
    changed = f.app[:-1] + bytes([f.app[-1] ^ 1])
    put(f.handler, changed, 0o500)
    trial("changed-handler", f.raw, "INTEGRITY")
    replaced = changed + b"replacement"
    intended = encode(mutate(f.descriptor, ("payloads.handler", measure(replaced))))
    put(f.handler, replaced, 0o500)
    env = f.stage(intended)
    invoke("stale-pin", f.engine, ["load"], {**env, PIN: f.pin}, error="INTEGRITY", trace=True)
    tested.add("stale-pin")
    f.check("same replacement with matching pin", intended)
    put(f.handler, f.app, 0o500)
    assert tested == set(TRIALS["descriptor-01"]["both"])
    print(f"descriptor-01: {len(tested)} real stages; timer-only 63/64 accepted, 65 refused; "
          "DESCRIPTOR > UNSUPPORTED; changed handler + stale pin refused; no store/app", flush=True)


def schema_edges(f):
    # Swap a required key for a stranger at constant arity. Check all
    # records, not just the top-level or first selector.
    n = 0
    for name in ["kind", "inputs.loader", "payloads.engine", "payloads.handler.bytes",
                 "contract.settings", "contract.roles.cli", STEPS, STEPS + ".0.input",
                 STEPS + ".0.input.kind", STEPS + ".1.delayMs", STEPS + ".2.input.step"]:
        extra = name.rpartition(".")[0]
        extra = extra + ".extra" if extra else "extra"
        for changes in [[(name, DELETE)], [(extra, True)], [(name, DELETE), (extra, True)]]:
            f.check(name, encode(mutate(f.descriptor, *changes)), "DESCRIPTOR")
            n += 1
    bad_id = ["", "9a", "a--b", "a-", "A", "é", "a\n", "a\x00b", "a_b", "a" * 64]
    plan = f.descriptor["contract"]["workflows"]["check"]
    for key, values in {
        "kind": ["descriptor", None], "revisionScheme": ["wrv1", "", None],
        "descriptorVersion": [True, 1.5, "1"], "engine": ["node", "Blood", 1],
        "inputs.algorithm": ["SHA256"], "inputs.runtime": ["A" * 64, "0" * 63, "g" * 64],
        "payloads.engine.sha256": ["0" * 65, "0" * 63 + "\n"],
        "payloads.handler.bytes": [0, -1, 0.5, 1.5, "2", True, FILE_LIMIT + 1],
        "contract.profile": ["", ".", ".a", "a.", "a..b", "local.1", "a." + "a" * 64],
        "contract.capabilities": [None, [], "timer", [""], ["timer", 3], ["new", "timer", "new"],
                                  ["new", "timer", "timer"], ["a--b"]],
        "contract.appId": bad_id, "contract.settings": [[], ["other"], ["WHARFIE_SETTING_WITNESS"] * 2],
        "contract.roles.activity": ["other"], "contract.roles.cli": ["engine"],
        "contract.interpreterPrefix": [None],
        "contract.workflows": [{}, [], {"bad.1": plan}, {"check": plan, "other": {"steps": []}}],
        STEPS: [[], {}, None], STEPS + ".1.id": bad_id,
        STEPS + ".0.kind": ["signal"], STEPS + ".1.delayMs": [-1, 1.5, SAFE + 1, "1", False],
        STEPS + ".2.input": [None, {"kind": "literal"}, {"kind": "other"},
                             {"kind": "step-output", "step": "missing"},
                             {"kind": "literal", "value": None, "step": "capture"}],
    }.items():
        for value in values:
            f.check(key, encode(mutate(f.descriptor, (key, value))), "DESCRIPTOR")
            n += 1
    # No activity or step references can mask these failures. A sorted
    # singleton exercises grammar alone; two identical valid IDs test uniqueness.
    timers = mutate(f.descriptor, (STEPS, [dict(id="wait", kind="timer", delayMs=1)]))
    f.check("unreferenced activity", encode(mutate(timers, ("contract.activities", ["a"]))))
    for names in ([], ["a", "a"], *([key] for key in bad_id)):
        f.check("isolated activity", encode(mutate(timers, ("contract.activities", names))), "DESCRIPTOR")
        n += 1
    for change in [("contract.capabilities", ["timer", "linear", "unsafe-activity"]),
                   ("contract.capabilities", ["linear"]), ("contract.roles.cli", None),
                   ("payloads.engine.bytes", 0), ("inputs.runtime", DELETE)]:
        bad = mutate(f.descriptor, ("contract.profile", "future.x-1"), change)
        f.check("mixed unsupported/malformed", encode(bad), "DESCRIPTOR")
        n += 1
    for size in (62, 63, 64):
        data = encode(mutate(f.descriptor, ("contract.appId", "a" * size)))
        f.check(f"appId-{size}", data, "DESCRIPTOR" if size > 63 else None)
    for count in (63, 64, 65):
        for field, value in [
            ("activities", sorted(["capture", "verify", *(f"x{i}" for i in range(count - 2))])),
            ("workflows", {f"w{i}": plan for i in range(count)}),
        ]:
            data = encode(mutate(f.descriptor, ("contract." + field, value)))
            f.check(f"{field}-{count}", data, "DESCRIPTOR" if count > 64 else None)
    for delay in (1, SAFE - 1, SAFE):
        f.check("delay", encode(mutate(f.descriptor, (STEPS + ".1.delayMs", delay))))
    f.check("blank lines", b" \r\n" + f.raw + b"\t\n")
    print(f"closed schema: {n} additional typed refusals; isolated activity/step grammar, empty and duplicate "
          "activities; ID, workflow and safe delay bounds", flush=True)


def pins(f):
    env = f.stage(f.raw)
    for value in (None, "", "a" * 63, f.pin + "\n", f.pin.upper(), "z" * 64, "0" * 64):
        controls = env.copy()
        if value is None:
            del controls[PIN]
        else:
            controls[PIN] = value
        invoke("missing/bad pin", f.engine, ["load"], controls, error="INTEGRITY")
    for value in (None, "descriptor.json", str(f.folder) + "/./descriptor.json",
                  str(f.folder) + "/../stage/descriptor.json", "/é" + "x" * 15, b"/\xff/descriptor.json"):
        controls = env.copy()
        if value is None:
            del controls[PATH]
        else:
            controls[PATH] = value
        invoke("missing/bad path", f.engine, ["load"], controls, error="INTEGRITY")
    for raw in (b"", f.raw + b"\n", f.raw + b"[]", b"\xff", b" " * (LIMIT + 1),
                encode(mutate(f.descriptor, ("contract.profile", "future.v1")))):
        put(f.file, raw, 0o400)
        invoke("pin before interpretation", f.engine, ["load"], env, error="INTEGRITY", trace=True)
    # Exceed the *payload* ceiling with otherwise legal JSON whitespace.
    # The bad pin differs only in the last padding byte of its preimage.
    block = b" " * LIMIT
    whole, tail = divmod(FILE_LIMIT - len(f.raw), LIMIT)
    prefix = sha256(f.raw)
    for _ in range(whole):
        prefix.update(block)
    prefix.update(block[:tail])
    stale = prefix.copy()
    stale.update(b"\t")
    prefix.update(b" ")
    f.file.unlink()
    with f.file.open("xb") as dst:
        dst.write(f.raw)
        for _ in range(whole):
            dst.write(block)
        dst.write(block[:tail + 1])
    f.file.chmod(0o400)
    assert f.file.stat().st_size == 268_435_457
    for pin, error in ((prefix.hexdigest(), "DESCRIPTOR"), (stale.hexdigest(), "INTEGRITY")):
        invoke("oversized pin", f.engine, ["load"], {**env, PIN: pin}, error=error, trace=True)
    print("268435457-byte descriptor: matched DESCRIPTOR, last-byte mismatch INTEGRITY", flush=True)
    f.check("foreign engine", encode(mutate(f.descriptor, ("engine", "rust"))), "INTEGRITY")
    for role in ("handler", "engine"):
        for field, value in (("sha256", "0" * 64), ("bytes", f.descriptor["payloads"][role]["bytes"] + 1)):
            f.check("wrong " + role + " " + field,
                    encode(mutate(f.descriptor, (f"payloads.{role}.{field}", value))), "INTEGRITY")
    # Refusal precedence after a matched pin: semantic checks before files.
    f.handler.unlink()
    f.check("missing handler", f.raw, "INTEGRITY")
    f.check("descriptor before payload", encode(mutate(f.descriptor, ("inputs.runtime", None))), "DESCRIPTOR")
    f.check("support before payload", encode(mutate(f.descriptor, ("contract.profile", "new"))), "UNSUPPORTED")
    put(f.handler, f.app, 0o500)
    print("pin: missing/malformed/stale, whitespace, invalid bytes, support, lengths and digests", flush=True)


def paths(f):
    env = f.stage(f.raw)
    token = (revision(f.descriptor)["id"] + "\n").encode()
    # PROBE and engine are different inodes with exactly the same bytes.
    assert not PROBE.samefile(f.engine) and PROBE.read_bytes() == f.engine.read_bytes()
    invoke("wrong executing inode", PROBE, ["load"], env, error="INTEGRITY")
    assert invoke("offline reader", PROBE, ["inspect"], env) == token
    f.folder.chmod(0o750)
    invoke("not private", f.engine, ["load"], env, error="INTEGRITY", metadata_only=f.folder)
    f.folder.chmod(0o700)
    alias = f.folder.parent / "alias"
    for path in (f.folder, f.folder.parent):
        alias.symlink_to(path)
        redirect = alias / f.file.relative_to(path)
        invoke("directory link", f.engine, ["load"], {**env, PATH: str(redirect)}, error="INTEGRITY")
        alias.unlink()
    for path, data, mode in ((f.file, f.raw, 0o400), (f.handler, f.app, 0o500), (f.engine, f.program, 0o500)):
        # Never start a substituted engine; the external reader uses the same
        # file checks without the additional /proc/self/exe requirement.
        for fault in ("hardlink", "symlink", "writable", "wrong-mode", "directory", "fifo", "missing"):
            path.rename(alias)
            if fault == "hardlink":
                os.link(alias, path)
            elif fault == "symlink":
                path.symlink_to(alias)
            elif fault == "writable":
                put(path, data, mode | 0o200)
            elif fault == "wrong-mode":
                put(path, data, mode ^ 0o100)
            elif fault == "directory":
                path.mkdir()
            elif fault == "fifo":
                os.mkfifo(path, mode)
            readable = fault in ("writable", "wrong-mode")
            if readable:
                reference = os.open(path, os.O_PATH | os.O_NOFOLLOW)
                try:
                    assert Path(f"/proc/self/fd/{reference}").read_bytes() == data
                finally:
                    os.close(reference)
            invoke(f"{path.name} {fault}", PROBE, ["inspect"], env, error="INTEGRITY",
                   metadata_only=path if readable else None)
            if fault == "directory":
                path.rmdir()
            else:
                path.unlink(missing_ok=True)
            alias.rename(path)
    # Alter engine data alone at the same length. Next append a synthetic
    # signature and change only the physical lock; the logical revision stays.
    put(f.engine, f.program[:-1] + bytes([f.program[-1] ^ 1]), 0o500)
    try:
        with verified_program(f.engine):
            raise AssertionError("driver accepted a changed executable")
    except ValueError as error:
        assert str(error) == "untrusted probe image"
    invoke("altered engine", PROBE, ["inspect"], env, error="INTEGRITY")
    signed = f.program + b"signature\n"
    signed_d = mutate(f.descriptor, ("payloads.engine", measure(signed)))
    controls = f.stage(encode(signed_d))
    put(f.engine, signed, 0o500)
    assert invoke("signed engine", PROBE, ["inspect"], controls) == token
    put(f.engine, f.program, 0o500)
    f.check("restored", f.raw)
    print("modes: directory and six readable leaf modes refused at O_PATH before any data open, "
          "including procfs reopen", flush=True)
    print("files: driver rejected changed engine before exec; trusted reader checked inode, modes, links "
          "including ancestors, dirs, FIFOs, absence, substitution and signing", flush=True)


def owners(f):
    # Change ownership only. The independently verified reader always runs
    # as the unprivileged runner, never as the owner of the foreign object.
    uid = os.geteuid()
    assert uid != 0
    env = f.stage(f.raw)
    token = (revision(f.descriptor)["id"] + "\n").encode()
    for path in (f.folder, f.file, f.engine, f.handler):
        before = path.lstat()
        assert before.st_uid == uid
        chown = ["/usr/bin/sudo", "-n", "/usr/bin/chown", "--no-dereference", "--"]
        subprocess.run([*chown, "0", path], check=True, timeout=10)
        try:
            after = path.lstat()
            assert after.st_uid == 0 and after.st_mode == before.st_mode and os.path.samestat(before, after)
            invoke("wrong owner " + path.name, PROBE, ["inspect"], env, error="INTEGRITY", metadata_only=path)
        finally:
            subprocess.run([*chown, str(uid), path], check=True, timeout=10)
        assert invoke("owner restored", PROBE, ["inspect"], env) == token
    print("ownership: directory and each leaf refused after successful O_PATH, before read; "
          "each restored stage accepted", flush=True)


def build_shim(root, name):
    shim = root / (name + ".so")
    subprocess.run(["/usr/lib/llvm-18/bin/clang", "-shared", "-fPIC", "-Wall", "-Werror",
                    Path(__file__).with_name(name + ".c"), "-o", shim], check=True, timeout=30)
    return shim


def interpose(f):
    # Only the offline reader loads the interposer. The driver watches the
    # two inodes independently of both the reader's result and the shim.
    env = f.stage(f.raw)
    shim = build_shim(f.folder.parent, "swap")
    libc = ctypes.CDLL(None)
    IN_OPEN, IN_MOVE_SELF = 0x20, 0x800
    for target in (f.file, f.engine, f.handler):
        original = target.lstat()
        spare = f.folder.parent / "spare"
        os.mkfifo(spare, stat.S_IMODE(original.st_mode))
        fifo = spare.lstat()
        watch = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
        assert watch >= 0
        try:
            def events():
                # Individual inode watches have no trailing name.
                return list(struct.iter_unpack("=iIII", os.read(watch, 4096)))

            old = libc.inotify_add_watch(watch, os.fsencode(target), IN_OPEN | IN_MOVE_SELF)
            new = libc.inotify_add_watch(watch, os.fsencode(spare), IN_OPEN)
            assert min(old, new) >= 0 and old != new
            controls = dict(env, LD_PRELOAD=str(shim), SWAP_TARGET=str(target), SWAP_FIFO=str(spare))
            invoke("interpose " + target.name, PROBE, ["inspect"], controls, error="INTEGRITY")
            assert os.path.samestat(original, spare.lstat()) and os.path.samestat(fifo, target.lstat())
            observed = events()
            assert observed == [(old, IN_MOVE_SELF, 0, 0), (old, IN_OPEN, 0, 0)], (target.name, observed)
            # Calibrate the same watch with the former name-based data open.
            # A nonblocking FIFO reader is visible even without a writer.
            os.close(os.open(target, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY))
            assert events() == [(new, IN_OPEN, 0, 0)], target.name
        finally:
            os.close(watch)
        spare.replace(target)
        assert os.path.samestat(original, target.lstat())
        print(f"interpose {target.name}: exchanged after O_PATH stat; only moved inode opened, "
              "INTEGRITY; name-based control observed FIFO open", flush=True)
    f.check("interposition restored", f.raw)


@contextmanager
def after_load(f, env, *, image=None, tracer=(), pass_fds=()):
    # The gate is after load and before recheck in one live consumer.
    with verified_program(f.engine, image=image) as executable, subprocess.Popen(
            [*tracer, executable, "recheck"], env=env, bufsize=0, pass_fds=pass_fds,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as p:
        try:
            assert select([p.stdout], [], [], 10)[0] and p.stdout.read(6) == b"ready\n"
            yield p
        finally:
            if p.poll() is None:
                p.kill()


def exchange_order(lines, phase, trigger, prior):
    # Trace the kernel order independently of the shim. Data opens go
    # through /proc/self/fd; -y identifies the actual inode's path.
    def read(path, result):
        return rb"read\(\d+<" + re.escape(os.fsencode(path)) + rb">, " + result

    if phase == "recheck":
        gate, = [i for i, line in enumerate(lines) if line.startswith(b"read(0<") and b'"G"' in line]
        lines = lines[gate + 1:]
    swap, = [i for i, line in enumerate(lines) if line.startswith(b"renameat2(")]
    assert b"RENAME_EXCHANGE" in lines[swap] and lines[swap].endswith(b"= 0")
    assert swap > 0 and re.fullmatch(read(trigger, rb".*\)\s+= [1-9]\d*"), lines[swap - 1])
    if prior is not None:
        # An earlier swap could fail on that open fd's own stamp check
        # even with check_names removed. Require the last lookup as well.
        eof = rb'"", 1\)\s+= 0'
        assert any(re.fullmatch(read(prior, eof), line) for line in lines[:swap - 1]), prior.name
        final, = [i for i, line in enumerate(lines) if i > swap and line.startswith(b"openat(")
                  and b'"' + os.fsencode(prior.name) + b'"' in line]
        assert any(re.fullmatch(read(trigger, eof), line) for line in lines[swap + 1:final]), trigger.name
        assert b"O_PATH" in lines[final] and lines[final].endswith(b"<" + os.fsencode(prior) + b">")


def late_names(f, shim):
    # Only the consumer gets LD_PRELOAD. Exchange identical bytes and
    # mode during the next read, with an unrelated sibling as a control.
    root = f.folder.parent
    arm, spare, log = root / "arm", root / "spare", root / "order"
    tracer = ["/usr/bin/strace", "-qq", "-y", "-s", "256", "-e", "trace=read,renameat2,openat",
              "-E", f"LD_PRELOAD={shim}", "-o", log]
    sibling = f.folder / "unselected"
    put(sibling, b"unselected", 0o400)
    env = f.stage(f.raw)
    for phase in ("load", "recheck"):
        for prior, trigger in [(f.file, f.engine), (f.engine, f.handler), (sibling, f.handler)]:
            before = prior.lstat()
            put(spare, prior.read_bytes(), stat.S_IMODE(before.st_mode))
            replacement = spare.lstat()
            controls = dict(env, READ_ARM=str(arm), READ_EXCHANGE=str(prior), READ_SPARE=str(spare))
            reject = prior != sibling
            if phase == "load":
                arm.symlink_to(trigger)
                out = invoke("late " + prior.name, f.engine, ["load"], controls, tracer=tracer,
                             error="INTEGRITY" if reject else None)
                if not reject:
                    assert out == (revision(f.descriptor)["id"] + "\n").encode()
            else:
                with after_load(f, controls, tracer=tracer) as p:
                    arm.symlink_to(trigger)
                    out, err = p.communicate(b"G", timeout=10)
                expected = (6, b"", b"INTEGRITY\n") if reject else (0, sha256(f.app).hexdigest().encode(), b"")
                assert (p.returncode, out, err) == expected, prior.name
            arm.unlink()
            assert os.path.samestat(before, spare.lstat()) and os.path.samestat(replacement, prior.lstat())
            assert prior.read_bytes() == spare.read_bytes()
            exchange_order(log.read_bytes().splitlines(), phase, trigger, prior if reject else None)
            log.unlink()
            spare.replace(prior)
        print(f"late {phase}: descriptor during engine read and engine during handler read exchanged "
              "after EOF; final O_PATH lookups refused both, unselected exchange accepted", flush=True)
    sibling.unlink()


def live_bytes(f, shim):
    # For the descriptor, change only JSON whitespace. Even parsing and
    # comparing the whole declaration again would miss this substitution.
    raw = f.raw + b"\n"
    arm = f.folder.parent / "arm"
    env = dict(f.stage(raw), LD_PRELOAD=str(shim), READ_ARM=str(arm))
    files = {f.file: raw, f.engine: f.program, f.handler: f.app}

    def stamp(path):
        s = path.lstat()
        return s.st_dev, s.st_ino, s.st_size, s.st_mode, s.st_uid, s.st_nlink, s.st_ctime_ns

    stamps = [stamp(path) for path in files]
    for target, data in files.items():
        for flip in (False, True):
            with TemporaryFile(buffering=0) as mirror:
                controls = dict(env, READ_COPY=str(mirror.fileno()))
                if flip:
                    controls["READ_FLIP"] = "1"
                with after_load(f, controls, pass_fds=(mirror.fileno(),)) as p:
                    assert mirror.tell() == 0
                    arm.symlink_to(target)
                    out, err = p.communicate(b"G", timeout=10)
                arm.unlink()
                mirror.seek(0)
                expected = data[:-1] + bytes([data[-1] ^ 3]) if flip else data
                assert mirror.read() == expected, (target.name, flip)
            assert [stamp(path) for path in files] == stamps
            assert all(path.read_bytes() == original for path, original in files.items())
            result = (6, b"", b"INTEGRITY\n") if flip else (0, sha256(f.app).hexdigest().encode(), b"")
            assert (p.returncode, out, err) == result, (target.name, flip)
        print(f"live {target.name}: exact post-gate copy accepted, final byte changed in memory "
              "gave INTEGRITY with all stamps and staged bytes intact", flush=True)


def recheck(f):
    def replace(path, data):
        # Keep the old inode alive until rename so the number cannot be reused.
        before = path.lstat()
        tmp = f.folder.parent / "replacement"
        put(tmp, data, stat.S_IMODE(before.st_mode))
        tmp.replace(path)
        assert not os.path.samestat(before, path.lstat())

    def rewrite(path, data):
        before = path.lstat()
        assert before.st_size == len(data) and path.read_bytes() != data
        path.chmod(0o600)
        with path.open("r+b") as dest:
            dest.write(data)
        path.chmod(stat.S_IMODE(before.st_mode))
        assert os.path.samestat(before, path.lstat()) and path.read_bytes() == data

    sibling = f.folder / "unselected"
    put(sibling, b"before", 0o400)
    new_descriptor = f.raw.replace(b'"delayMs":2000', b'"delayMs":2001')
    new_handler = f.app[:-1] + bytes([f.app[-1] ^ 1])
    positives = ("none", "unselected")
    for fault in (*positives, "directory-mode", "same-handler", "same-engine", "same-descriptor",
                  "handler", "descriptor", "in-place-handler", "in-place-descriptor"):
        env = f.stage(f.raw)
        with after_load(f, env) as p:
            try:
                assert set(os.listdir(f"/proc/{p.pid}/fd")) == {"0", "1", "2"}
                root = f.folder.stat()
                if fault == "unselected":
                    replace(sibling, b"after")
                    # Unrelated directory entries can also change link count.
                    (f.folder / "other").mkdir(0o700)
                    assert root.st_nlink != f.folder.stat().st_nlink
                elif fault == "directory-mode":
                    f.folder.chmod(0o500)  # independently valid, but not as loaded
                elif fault == "same-handler":
                    replace(f.handler, f.app)
                elif fault == "same-engine":
                    replace(f.engine, f.program)
                elif fault == "same-descriptor":
                    replace(f.file, f.raw)
                elif fault == "handler":
                    replace(f.handler, new_handler)
                elif fault == "descriptor":
                    replace(f.file, new_descriptor)
                elif fault == "in-place-handler":
                    rewrite(f.handler, new_handler)
                elif fault == "in-place-descriptor":
                    rewrite(f.file, new_descriptor)
                if fault.startswith("in-place"):
                    assert root.st_ctime_ns == f.folder.stat().st_ctime_ns
                out, err = p.communicate(b"G", timeout=10)
            finally:
                if fault == "directory-mode":
                    f.folder.chmod(0o700)
        if fault in positives:
            assert (p.returncode, out, err) == (0, sha256(f.app).hexdigest().encode(), b"")
        else:
            assert (p.returncode, out, err) == (6, b"", b"INTEGRITY\n"), fault
        put(f.handler, f.app, 0o500)
    sibling.unlink()
    (f.folder / "other").rmdir()
    print("live recheck: only stdio retained, unselected sibling allowed; mode, three identical-byte "
          "replacements, changed descriptor/handler and both in-place changes refused", flush=True)


def missing_reads(f, raw, image):
    # Observe the kernel's read results, including every byte, in a private
    # trace. File names come from the traced fds, not from the open arguments.
    expected = {os.fsencode(f.file): raw, os.fsencode(f.engine): image, os.fsencode(f.handler): f.app}
    log = f.folder.parent / "reads"
    tracer = ["/usr/bin/strace", "-qq", "-y", "-xx", "-s", str(max(map(len, expected.values())) + 1),
              "-e", "trace=read", "-o", log]
    with after_load(f, f.stage(raw), image=image, tracer=tracer) as p:
        out, err = p.communicate(b"G", timeout=30)
    assert (p.returncode, out, err) == (0, sha256(f.app).hexdigest().encode(), b"")

    def unhex(value):
        return bytes.fromhex(value.replace(b"\\x", b"").decode("ascii"))

    load, live = {}, {}
    phase = load
    for line in log.read_bytes().splitlines():
        record = re.fullmatch(rb'read\((\d+)<([^>]+)>, "([^"]*)", (\d+)\)\s+= (\d+)', line)
        assert record, "unrecognized or truncated read"
        fd, path, data, requested, returned = record.groups()
        chunk = unhex(data)
        assert len(chunk) == int(returned) <= int(requested)
        if fd == b"0":
            if chunk:
                assert phase is load and chunk == b"G"
                phase = live
            continue
        if path.startswith(b"\\x"):
            path = unhex(path)
        if path not in expected:
            assert phase is load  # dynamic loader
            continue
        assert int(requested) > 0  # a zero-size read cannot witness EOF
        phase.setdefault(path, []).append((fd, chunk))
    log.unlink()
    assert phase is live and load.keys() == expected.keys()
    for streams in (load, live):
        for path, calls in streams.items():
            fds, chunks = zip(*calls)
            assert len(set(fds)) == 1 and all(chunks[:-1]) and chunks[-1] == b"", path
            assert b"".join(chunks) == expected[path], path
    return {os.path.basename(name).decode() for name in expected.keys() - live.keys()}


def recheck_reads(f):
    missing = missing_reads(f, f.raw, f.program)
    assert not missing, missing
    print(f"post-gate reads: exact descriptor ({len(f.raw)}), engine ({len(f.program)}), "
          f"handler ({len(f.app)}) bytes and nonzero-request EOF on each", flush=True)
    # Same successful load, gate, final name checks and handler digest. A
    # witness that only looked at any of those would accept this build too.
    with TemporaryDirectory() as temp:
        root = PROBE.parent
        workspace = shutil.copytree(root / "stage", Path(temp) / "stage")
        source = workspace / "lib/files.blood"
        source.write_bytes(omit_remeasure(source.read_bytes()))
        build = Path("experiments/blood-runtime/toolchain/build.sh").resolve()
        control = Path(temp) / "omitted"
        subprocess.run(["/bin/bash", build, root, "probe.main", control],
                       cwd=workspace / "probe", check=True, timeout=90)
        image = control.read_bytes()
        assert image.startswith(b"\x7fELF") and image != PROGRAM
        documents, inputs = source_locks(workspace, omitted=True)
        assert inputs["dependencies"] == f.descriptor["inputs"]["dependencies"]
        assert inputs["runtime"] != f.descriptor["inputs"]["runtime"]
        assert inputs["loader"] != f.descriptor["inputs"]["loader"]
        raw = encode(mutate(f.descriptor, ("inputs", inputs), ("payloads.engine", measure(image))))
        retain("omitted-reread", documents, raw)
        put(f.engine, image, 0o500)
        try:
            missing = missing_reads(f, raw, image)
            assert missing == {"descriptor.json", "engine"}, missing
        finally:
            put(f.engine, f.program, 0o500)
        print("omitted both remeasure calls: load and handler pass, witness caught exactly "
              "descriptor.json and engine missing after gate", flush=True)


def payload_limits(f):
    token = (revision(f.descriptor)["id"] + "\n").encode()
    for path, raw in ((f.engine, f.program), (f.handler, f.app)):
        for size in (FILE_LIMIT - 1, FILE_LIMIT, FILE_LIMIT + 1):
            # Sparse ELF with actual length, actual hash. Do not execute it.
            path.unlink()
            with path.open("xb") as dest:
                dest.write(raw)
                dest.truncate(size)
            path.chmod(0o500)
            with path.open("rb") as src:
                lock = dict(bytes=size, sha256=file_digest(src, "sha256").hexdigest())
            d = mutate(f.descriptor, ("payloads." + path.name, lock))
            error = "DESCRIPTOR" if size > FILE_LIMIT else None
            result = invoke("file bound", PROBE, ["inspect"], f.stage(encode(d)), error=error)
            if not error:
                assert result == token
        put(path, raw, 0o500)
        print(f"{path.name}: actual 268435455/268435456 bytes accepted, 268435457 refused", flush=True)


def request_report(d, value, workflow="check", name="check"):
    rev, plan, run, cont, inv = [r["id"] for r in chain(d, workflow, name)[:5]]
    definition = d["contract"]["workflows"][workflow]
    step = definition["steps"][0]
    selected = step["input"].get("value", value)
    binding = dict(revisionId=rev, planId=plan, workflowId=workflow, input=value, caller={"metadata": {}})
    return dict(planId=plan, runId=run, definitionSha256=sha256(encode(definition)).hexdigest(),
                binding=binding, stepId=step["id"], activityId=step["activity"],
                continuationId=cont, invocationId=inv, selected=selected)


def transplants(f):
    env = f.stage(f.raw)
    rev = revision(f.descriptor)["id"]
    app = f.descriptor["contract"]["appId"]
    other = mutate(f.descriptor, ("contract.appId", "other"), (STEPS + ".1.delayMs", 60000))
    assert app != other["contract"]["appId"] and rev != revision(other)["id"]
    for operation, expected in {
        "validate": b"",
        "export": f"{app} {rev}\n".encode(),
        "request": encode(request_report(f.descriptor, dict(path="/x"))),
        "recheck": sha256(f.app).hexdigest().encode(),
    }.items():
        result = invoke("detached declaration", f.engine, ["transplant", "copy", operation], env, encode(other))
        assert result == expected, operation
        for field in ("app", "revision", "both"):
            invoke(f"{field} -> {operation}", f.engine, ["transplant", field, operation],
                   env, encode(other), "INTEGRITY")
    print("snapshot: detached edits isolated; app, revision and both refused at all four Stage boundaries", flush=True)


def admissions(f):
    mapped = dict(path="/private-input/./keep//é")
    other = dict(path="/private-input/other")
    caller = {"metadata": {}}

    def check(d, value=mapped, workflow="check", name="check", raw=None):
        result = invoke("request", f.engine, ["request", workflow, name], f.stage(raw if raw is not None else encode(d)),
                        encode(value), trace=True)
        expected = request_report(d, value, workflow, name)
        assert result == encode(expected), (name, workflow, len(result))
        return expected

    base = check(f.descriptor)
    alt = check(f.descriptor, other)
    assert alt["runId"] == base["runId"] and alt["binding"] != base["binding"]
    assert check(f.descriptor, name="a" * 63)["runId"] != base["runId"]
    assert check(mutate(f.descriptor, ("contract.appId", "a-0")))["runId"] != base["runId"]
    delayed = check(mutate(f.descriptor, (STEPS + ".1.delayMs", 60000)), other)
    assert delayed["runId"] == base["runId"] and delayed["planId"] != base["planId"]
    plan = f.descriptor["contract"]["workflows"]["check"]
    second = mutate(f.descriptor, ("contract.workflows.other", plan))
    custom = mutate(second, ("contract.workflows.other.steps.0.id", "start-here"),
                    ("contract.workflows.other.steps.2.input.step", "start-here"))
    check(custom, workflow="other")
    check(literal(f.descriptor))
    nested = mutate(literal(f.descriptor), (STEPS + ".0.input.value", {"value": [False, {"x": "é"}]}))
    first, second = check(nested), check(nested, other)
    assert first["selected"] == second["selected"] and first["binding"] != second["binding"]
    for n in (4095, 4096):
        path = "/" + "x" * (n - 3) + "é"
        assert len(path.encode()) == n
        check(f.descriptor, dict(path=path))
    env = f.stage(f.raw)
    for name, workflow in (("", "check"), ("9bad", "check"), ("A", "check"),
                           ("a" * 64, "check"), ("check", "missing"), ("check", "Check")):
        invoke("bad IDs", f.engine, ["request", workflow, name], env, encode(mapped), "USAGE")
    for raw in [b"", b"{}", b"null", b'{"path":"/x","x":1}', b'{"path":null}', b'{"path":"/\xff"}',
                b'{"path":"/x","path":"/x"}', encode(mapped) + b"[]",
                *(encode(dict(path=p)) for p in ("", "relative", "/a\x00b", "/" + "x" * 4094 + "é"))]:
        invoke("bad mapped input", f.engine, ["request", "check", "check"], env, raw, "MAPPER")

    capture = dict(path="/x", bytes=6, sha256=sha256(b"alpha\n").hexdigest())
    timer = dict(scheduledAt=1, dueAt=2001, firedAt=2001)
    prefix = encode([capture, timer])
    assert invoke("prior", f.engine, ["select", "2"], env, prefix) == encode(capture)
    for index, outputs in ((2, [capture]), (2, [capture, timer, 0]), (3, [capture, timer, 0])):
        invoke("bad ordinal", f.engine, ["select", str(index)], env, encode(outputs), "INTEGRITY")
    from_timer = mutate(f.descriptor, (STEPS + ".2.input.step", "wait"))
    assert invoke("timer", f.engine, ["select", "2"], f.stage(encode(from_timer)), prefix) == encode(timer)
    for size in (983039, 983040, 983041):
        payload = "x" * (size - len(encode(dict(caller=caller, input=""))))
        d = mutate(literal(f.descriptor), (STEPS + ".0.input.value", payload))
        f.check("literal declaration", encode(d))
        if size <= 983040:
            check(d)
        else:
            invoke("too large", f.engine, ["request", "check", "check"], f.stage(encode(d)),
                   encode(mapped), "DESCRIPTOR")
        # The same bytes on a later, unselected literal don't block admission.
        if size == 983041:
            check(mutate(f.descriptor, (STEPS + ".2.input", dict(kind="literal", value=payload))))
    # The accepted inputs expand from 1e15 to 16 decimal digits. The actual
    # plan and envelope fit independently; the old joint report did not.
    selected = [10**15] * 56_000
    later = [10**15] * 145_000
    expanded = mutate(literal(f.descriptor), (STEPS + ".0.input.value", selected),
                      (STEPS + ".2.input", dict(kind="literal", value=later)))
    compact = encode(expanded).replace(b"1000000000000000", b"1e15")
    definition = expanded["contract"]["workflows"]["check"]
    assert compact.count(b"1e15,") == 200_998 and compact.count(b"1e15]") == 2 and len(compact) <= LIMIT
    assert len(encode(dict(caller=caller, input=selected))) <= 983_040
    assert len(chain(expanded)[1]["canonicalHex"]) // 2 <= 4 * LIMIT
    assert len(encode(dict(definition=definition, selected=selected))) > 4 * LIMIT
    check(expanded, raw=compact)
    print("request: exact binding, IDs and selectors, workflow/step != activity, UTF-8 path "
          "4095/4096/4097, initial envelope 983039/983040/983041, 56000 + 145000 compact literals", flush=True)


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("proof requires assertions")
    # Check only the upstream source revision against the pinned toolchain.
    # No bytes from the install/build scripts enter the dependency document.
    assert f"blood_commit={BLOOD_SOURCE}" in Path("experiments/blood-runtime/toolchain/lock.sh").read_text().splitlines()
    PROGRAM = PROBE.read_bytes()
    assert PROGRAM.startswith(b"\x7fELF")
    EVIDENCE = PROBE.parent / "stage-locks"
    EVIDENCE.mkdir(mode=0o700)
    check_bundle()
    TRIALS = json.loads((CONTRACT / "trials.json").read_bytes())["cases"]
    probes = json.loads((CONTRACT / "schedules.json").read_bytes())["probes"]
    *canonical_lines, tail = (VECTORS / "canonical.raw").read_bytes().split(b"\n")
    assert not tail
    with TemporaryDirectory() as temp:
        fixture = Fixture(Path(temp))
        transplants(fixture)
        admissions(fixture)
        identities(fixture, probes["identity-01"], canonical_lines)
        codec_controls(fixture, probes["codec-01"], canonical_lines)
        declarations(fixture, probes["descriptor-01"])
        schema_edges(fixture)
        pins(fixture)
        paths(fixture)
        owners(fixture)
        interpose(fixture)
        recheck(fixture)
        recheck_reads(fixture)
        shim = build_shim(Path(temp), "read")
        late_names(fixture, shim)
        live_bytes(fixture, shim)
        payload_limits(fixture)
        assert not any(fixture.store.iterdir())
