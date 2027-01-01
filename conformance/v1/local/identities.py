"""Reconstruct every projection from fixed inputs, independently of the answers."""

from base64 import urlsafe_b64encode
from hashlib import sha256
from pathlib import Path

from codec import canonical, decode, require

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
    else:
        rows.append(answer("codec", "codec", decode((M1 / "vectors/order.raw").read_bytes())))
    return rows


def inherited():
    vectors = M1 / "vectors"
    descriptor = decode((M1 / "descriptor.json").read_bytes())
    rows = chain(descriptor, "check", "check")
    expected = decode((vectors / "ids.json").read_bytes())
    require(expected == dict(algorithm="sha256", separatorHex="00",
                             vectors=[row for row, _ in rows]), "m1-ids")
    require((vectors / "canonical.raw").read_bytes() == b"".join(
        raw + b"\n" for _, raw in rows), "m1-preimages")


if __name__ == "__main__":
    inherited()
    descriptor = decode((LOCAL / "descriptor.raw").read_bytes())
    for row, raw in chain(descriptor, "publish", "print", "single"):
        print(*row.values(), raw.decode())
