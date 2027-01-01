"""Reconstruct every projection from fixed inputs, independently of the answers."""

from base64 import urlsafe_b64encode
from copy import deepcopy
from hashlib import sha256
from pathlib import Path

from codec import canonical, decode, exact, rejects, require

LOCAL = Path(__file__).resolve().parent
M1 = LOCAL.parent

# Never extract a type prefix, domain, or separator from an answer under test.
TYPES = {
    "revision": ("wrv1", "wharfie:portable-revision:v1"),
    "plan": ("wfp", "wharfie:workflow-plan:v1"),
    "run": ("wfr", "wharfie:workflow-run:v1"),
    "continuation": ("wfc", "wharfie:workflow-continuation:v1"),
    "timer": ("wft", "wharfie:workflow-timer:v1"),
    "signal": ("wfs", "wharfie:workflow-signal-wait:v1"),
    "invocation": ("wfi", "wharfie:workflow-invocation:v1"),
    "attempt": ("wla", "wharfie:execution-ledger-attempt:v10"),
    "direct-run": ("wfr", "wharfie:portable-activity-run:v1"),
    "direct-invocation": ("wfi", "wharfie:portable-activity-invocation:v1"),
    "codec": ("wcv", "wharfie:codec-vector:v1"),
}


def answer(kind, name, value):
    prefix, domain = TYPES[kind]
    raw = canonical(value)
    digest = sha256(domain.encode() + b"\0" + raw).digest()
    encoded = urlsafe_b64encode(digest).rstrip(b"=").decode()
    row = dict(name=name, domain=domain, sha256=digest.hex(), id=prefix + "_" + encoded)
    return row, raw


def revision(descriptor):
    require(descriptor["revisionScheme"] == TYPES["revision"][1], "scheme")
    return dict(kind="portableRevision", schemaVersion=1,
                **{k: descriptor[k] for k in ("contract", "descriptorVersion", "engine", "inputs")})


def sample_descriptor(engine, kind, variant, delay):
    """Synthetic M1 stage for partition and byte probes, never an executable."""
    doc = decode((M1 / "descriptor.json").read_bytes())
    doc["engine"] = engine
    doc["inputs"]["source"] = sha256(("source:" + variant).encode()).hexdigest()
    doc["inputs"]["runtime"] = sha256(f"runtime:{engine}:{kind}".encode()).hexdigest()
    for role, data in (("handler", variant.encode()), ("engine", f"{engine}:{kind}".encode())):
        doc["payloads"][role] = dict(bytes=len(data), sha256=sha256(data).hexdigest())
    doc["contract"]["workflows"]["check"]["steps"][1]["delayMs"] = delay
    return doc


def chain(descriptor, workflow, request, direct=None):
    rows = []

    def add(family, name, **fields):
        row, raw = answer(family, name, fields)
        rows.append((row, raw))
        return row["id"]

    contract = descriptor["contract"]
    app = contract["appId"]
    definition = contract["workflows"][workflow]
    rev = add("revision", "revision", **revision(descriptor))
    plan = add("plan", "plan", appId=app, revisionId=rev, workflowId=workflow,
               definition=definition, kind="workflowPlan", schemaVersion=1)
    run = add("run", "run", appId=app, idempotencyKey=request)
    for i, step in enumerate(definition["steps"]):
        key = step["id"]
        pos = dict(runId=run, stepId=key, stepIndex=i)
        link = add("continuation", key + "-continuation", **pos, planId=plan)
        if step["kind"] in ("timer", "signal"):
            add(step["kind"], step["kind"], **pos, planId=plan)
        else:
            inv = add("invocation", key + "-invocation", **pos,
                      continuationId=link, activityId=step["activity"])
            add("attempt", key + "-attempt", runId=run, invocationId=inv, generation=1)
    if direct:
        manual = add("direct-run", "direct-run", appId=app, idempotencyKey=direct)
        inv = add("direct-invocation", "direct-invocation", runId=manual,
                  revisionId=rev, activityId="save")
        for g in (1, 2):
            add("attempt", f"direct-attempt-{g}", runId=manual, invocationId=inv, generation=g)
    return rows


def sample_links(manifest, kind, variant):
    doc = sample_descriptor("rust", kind, variant, manifest["delayMs"])
    rows = chain(doc, manifest["workflowId"], manifest["name"])
    return {row["name"]: row["id"] for row, _ in rows}


def check_m1_ids(probe):
    vectors = M1 / "vectors"
    descriptor = decode((M1 / "descriptor.json").read_bytes())

    def projections(doc):
        rows = chain(doc, "check", "check")
        for name, source in (("codec", "order"), ("escapes", "escapes")):
            rows.append(answer("codec", name, decode((vectors / (source + ".raw")).read_bytes())))
        return rows

    rows = projections(descriptor)
    expected = decode((vectors / "ids.json").read_bytes())
    require(len(rows) == 13 and expected == dict(algorithm="sha256", separatorHex="00",
                                                 vectors=[row for row, _ in rows]), "m1-ids")
    require((vectors / "canonical.raw").read_bytes() == b"".join(
        raw + b"\n" for _, raw in rows), "m1-preimages")
    equivalent = decode((vectors / "order-equivalent.raw").read_bytes())
    require(exact(answer("codec", "codec", equivalent), rows[11]), "equivalent-row-12")

    require(exact(probe["changedRows"], [1, 2, 4, 5, 6, 7, 8, 9, 10, 11])
            and exact(probe["sameRows"], [3, 12, 13]), "identity-scope")
    for key, change in probe["changes"].items():
        other = deepcopy(descriptor)
        if key == "engine":
            other[key] = change[key]
        elif key == "delay":
            require(exact(change, dict(stepIndex=1, delayMs=60000)), "identity-scope")
            steps = other["contract"]["workflows"]["check"]["steps"]
            steps[change["stepIndex"]]["delayMs"] = change["delayMs"]
        else:
            other["inputs"][key] = sha256(change["lockUtf8"].encode()).hexdigest()
        for i, ((old, raw), (new, revised)) in enumerate(zip(rows, projections(other), strict=True), 1):
            changed = i in probe["changedRows"]
            require(changed != (i in probe["sameRows"]) and (raw != revised) == changed
                    and (old["sha256"] != new["sha256"]) == changed
                    and (old["id"] != new["id"]) == changed, "identity-scope")
    signed = deepcopy(descriptor)
    for phase in ("beforeUtf8", "afterUtf8"):
        data = probe["signing"][phase].encode()
        payload = dict(bytes=len(data), sha256=sha256(data).hexdigest())
        require(exact(descriptor["payloads"]["engine"], payload) == (phase == "beforeUtf8"), "artifact")
        signed["payloads"]["engine"] = payload
        require(exact(projections(signed), rows), "signing")

    # A syntactically valid foreign ID must still fail the retained link.
    links = {"timer.timerId": 8, "cursor.continuationId": 9, "attempts[0].attemptId": 6}
    clean = {key: rows[i - 1][0]["id"] for key, i in links.items()}

    def export(copy):
        require(copy == clean, "INTEGRITY")

    export(clean)
    for mutation in probe["links"].values():
        field = mutation["field"]
        require(links[field] == mutation["row"], "link-row")
        row, raw = rows[links[field] - 1]
        altered = canonical(dict(decode(raw), **mutation["replace"]))
        digest = sha256(mutation["domain"].encode() + b"\0" + altered).digest()
        wrong = mutation["prefix"] + "_" + urlsafe_b64encode(digest).rstrip(b"=").decode()
        require(digest.hex() != row["sha256"] and len(wrong) == len(clean[field])
                and wrong[:4] == clean[field][:4], "link-mutant")
        corrupt = {**clean, field: wrong}
        before = canonical(corrupt)
        rejects("INTEGRITY", export, corrupt)
        require(canonical(corrupt) == before, "link-write")
    return {row["name"]: row["id"] for row, _ in rows}


def compare(descriptor, answers):
    rows = chain(descriptor, "publish", "print", "single")
    expected = b"".join(
        f"{r['name']} {r['domain']} {r['sha256']} {r['id']} ".encode() + raw + b"\n"
        for r, raw in rows
    )
    require(len(rows) == 14 and exact(answers, expected), "lock-link")
    return {r["name"]: r["id"] for r, _ in rows}


def check_ids():
    raw = (LOCAL / "descriptor.raw").read_bytes()
    descriptor = decode(raw)
    require(raw == canonical(descriptor) + b"\n", "descriptor-bytes")
    for role in ("source", "dependencies", "loader", "runtime", "engine", "handler"):
        blob = (role + "\n").encode()
        digest = sha256(blob).hexdigest()
        if role in ("engine", "handler"):
            require(exact(descriptor["payloads"][role], dict(bytes=len(blob), sha256=digest)),
                    "staged-file")
        else:
            require(descriptor["inputs"][role] == digest, "source-lock")
    answers = (LOCAL / "vectors.raw").read_bytes()
    ids = compare(descriptor, answers)
    for old, new in ((b"wrv1_", b"wrv2_"), (b":workflow-plan:", b":workflow-run:"),
                     (b'"generation":1', b'"generation":true'), (b'"stepIndex":0', b'"stepIndex":false'),
                     (b'"generation":2', b'"generation":1'), (b'"stepIndex":1', b'"stepIndex":2')):
        rejects("lock-link", compare, descriptor, answers.replace(old, new, 1))
    for scheme in ("wharfie:revision:v1", "wharfie:native-executable-revision:v1", ""):
        rejects("scheme", compare, dict(descriptor, revisionScheme=scheme), answers)
    for path, change in [
        (("engine",), "blood"),
        (("contract", "workflows", "publish", "steps", 2, "timeoutMs"), 11),
        (("contract", "writerGroups", "save"), "paper"),
        *((("inputs", key), "0" * 64) for key in ("source", "dependencies", "runtime", "loader")),
    ]:
        other = deepcopy(descriptor)
        target = other
        for key in path[:-1]:
            target = target[key]
        target[path[-1]] = change
        changed = chain(other, "publish", "print", "single")
        for i, key in enumerate(("revision", "plan", "run")):
            require((changed[i][0]["id"] == ids[key]) == (key == "run"), "identity-scope")
        rejects("lock-link", compare, other, answers)
    # Signing changes the measured binary, not a source lock or logical ID.
    signed = deepcopy(descriptor)
    signed["payloads"]["engine"] = dict(bytes=8, sha256=sha256(b"engine\n!").hexdigest())
    compare(signed, answers)
    return ids
