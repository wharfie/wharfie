"""Raw spelling, depth and closed local descriptor controls."""

import re
from tempfile import TemporaryFile

from codec import SAFE, authored, canonical, decode, rejects, require
from identities import LOCAL, M1, TYPES


def triplet(n, reason, probe):
    # Exercise the normal path on both positives, and demand this refusal
    # from the same path on the one-unit overrun.
    probe(n - 1)
    probe(n)
    rejects(reason, probe, n + 1)


def keys(record, names):
    require(type(record) is dict and record.keys() == set(names.split()), "fields")


def logical(key):
    require(type(key) is str and len(key) <= 63
            and re.fullmatch("[a-z][a-z0-9]*(?:-[a-z0-9]+)*", key), "id")


def positive(value):
    require(type(value) is int and 0 < value <= SAFE, "positive")


def step(record, previous, activities):
    require(type(record) is dict, "fields")
    kind = record.get("kind")
    if kind == "timer":
        keys(record, "id kind delayMs")
        positive(record["delayMs"])
    elif kind == "signal":
        keys(record, "id kind")
    else:
        timed = "timeoutMs" in record
        keys(record, "id kind activity input" + (" timeoutMs" if timed else ""))
        require(kind == "activity" and record["activity"] in activities, "activity")
        if timed:
            positive(record["timeoutMs"])
        choice = record["input"]
        require(type(choice) is dict, "selector")
        if choice.get("kind") == "literal":
            keys(choice, "kind value")
            authored(choice["value"])
        elif choice.get("kind") == "step-output":
            keys(choice, "kind step")
            require(type(choice["step"]) is str and choice["step"] in previous, "selector")
        else:
            require(choice == {"kind": "workflow-input"}, "selector")
    logical(record["id"])
    require(record["id"] not in previous, "step-id")
    previous.add(record["id"])


def descriptor(raw):
    require(0 < len(raw) <= 1048576, "descriptor-bytes")
    data = decode(raw)
    keys(data, "kind descriptorVersion revisionScheme engine contract inputs payloads")
    require(data["kind"] == "wharfie.portable.descriptor" and data["descriptorVersion"] == 2
            and data["revisionScheme"] == TYPES["revision"][1]
            and data["engine"] in ("rust", "blood"), "descriptor")
    locks = data["inputs"]
    keys(locks, "algorithm source dependencies runtime loader")
    require(locks["algorithm"] == "sha256", "algorithm")
    keys(data["payloads"], "engine handler")
    for record in data["payloads"].values():
        keys(record, "bytes sha256")
        positive(record["bytes"])
        require(record["bytes"] <= 268435456, "file-size")
    for digest in [locks[key] for key in locks if key != "algorithm"] + [
        record["sha256"] for record in data["payloads"].values()
    ]:
        require(type(digest) is str and re.fullmatch("[a-f0-9]{64}", digest), "digest")
    contract = data["contract"]
    variable = {"activities", "writerGroups", "appId", "workflows"}
    fixed = dict(profile="local.v1", capabilities=["linear", "signals", "timer", "unsafe-activity"],
                 operatorVersion=2, processVersion=2, protocolVersion=1, interpreterPrefix=[],
                 settings=["WHARFIE_SETTING_WITNESS"],
                 roles=dict(cli="handler", mapper="handler", activity="handler"))
    require(type(contract) is dict and variable <= contract.keys() and canonical(fixed) == canonical(
        {k: v for k, v in contract.items() if k not in variable}), "contract")
    logical(contract["appId"])
    activities = contract["activities"]
    require(type(activities) is list and 1 <= len(activities) <= 64, "activities")
    for activity in activities:
        logical(activity)
    require(activities == sorted(set(activities)), "activity-order")
    require(type(contract["writerGroups"]) is dict, "group")
    for activity, group in contract["writerGroups"].items():
        require(activity in activities, "group")
        logical(group)
    require(type(contract["workflows"]) is dict and 1 <= len(contract["workflows"]) <= 64, "workflows")
    for name, plan in contract["workflows"].items():
        logical(name)
        keys(plan, "steps")
        require(type(plan["steps"]) is list and 1 <= len(plan["steps"]) <= 64, "steps")
        seen = set()
        for record in plan["steps"]:
            step(record, seen, activities)
    return contract


def check_descriptor():
    raw = (LOCAL / "descriptor.raw").read_bytes()
    descriptor(raw)
    triplet(1048576, "descriptor-bytes", lambda n: descriptor(raw.ljust(n)))
    triplet(63, "id", lambda n: logical("a" * n))
    rejects("id", logical, "")

    def replace(path, value):
        copy = decode(raw)
        target = copy["contract"]
        for item in path[:-1]:
            target = target[item]
        target[path[-1]] = value
        descriptor(canonical(copy))

    steps = ["workflows", "publish", "steps"]
    for field, bad, reason in [
        (["workloads"], {}, "contract"), (["protocolVersion"], True, "contract"),
        (["writerGroups"], [], "group"), (["workflows"], [None], "workflows"),
        (["writerGroups", "extra"], "g", "group"),
        (["activities"], ["save", "save"], "activity-order"),
        (steps + [0, "timeoutMs"], 1, "fields"),
        (steps + [2, "timeoutMs"], 0, "positive"),
        (steps + [2, "activity"], "missing", "activity"),
        (steps + [2, "id"], "go", "step-id"),
        (steps + [2, "input"], None, "selector"),
        (steps + [2, "input", "step"], "write", "selector"),
        (steps + [2, "input", "value"], 42, "fields"),
    ]:
        rejects(reason, replace, field, bad)
    plan = decode(raw)["contract"]["workflows"]["publish"]
    rejects("selector", replace, steps, list(reversed(plan["steps"])))
    triplet(64, "steps", lambda n: replace(steps, [
        dict(id=f"s{i}", kind="timer", delayMs=1) for i in range(n)]))
    triplet(64, "activities", lambda n: replace(["activities"], [
        f"a{i:02}" for i in range(n - 1)] + ["save"]))
    triplet(64, "workflows", lambda n: replace(["workflows"], {
        f"w{i}": plan for i in range(n)}))

    def stage(n):
        doc = decode(raw)
        with TemporaryFile() as f:
            f.truncate(n)
            doc["payloads"]["handler"]["bytes"] = f.seek(0, 2)
            descriptor(canonical(doc))

    triplet(268435456, "file-size", stage)


def check_values(matrix):
    invalid = {
        "duplicate": "duplicate", "exponent": "unsafe", "high-surrogate": "surrogate",
        "low-surrogate": "surrogate", "negative-zero": "negative-zero",
        "non-bmp-duplicate": "duplicate", "overflow": "unsafe", "rounded": "rounded",
        "trailing": "syntax", "unsafe": "unsafe", "utf8": "utf8",
    }
    folder = M1 / "vectors/reject"
    if matrix:
        invalid.update(bom="syntax", underflow="rounded")
    require({p.stem for p in folder.glob("*.raw")} == invalid.keys(), "negative-set")
    require((folder / "utf8.raw").read_bytes() == b'"\xc3("\n', "utf8-bytes")
    errors = [(reason, (folder / (key + ".raw")).read_bytes()) for key, reason in invalid.items()]
    for line in (LOCAL / "rejected.raw").read_bytes().splitlines():
        reason, raw = line.split(b" ", 1)
        errors.append((reason.decode(), raw))
    accepted = [line.split(b" ", 1) for line in (LOCAL / "accepted.raw").read_bytes().splitlines()]
    require(len(accepted) == 4 and len(errors) == len(invalid) + 15, "raw-inventory")

    # Surround the original bytes, including invalid UTF-8. None of these
    # lexical probes may 'pass' just through rejecting a surrounding schema.
    for path in ("", "contract.workflows.w.steps.0.input.value", "input", "caller.metadata.m",
                 "fields.m", "result", "error.details.m", "value", "outputs.0.value"):
        fields = path.split(".") if path else []
        outer = None
        for key in reversed(fields):
            outer = [outer] if key == "0" else {key: outer}
        left, right = canonical(outer).split(b"null")
        for token, expected in accepted:
            actual = decode(left + token + right)
            for key in fields:
                actual = actual[0] if key == "0" else actual[key]
            require(canonical(actual) == expected, "canonical-value")
        for reason, token in errors:
            rejects(reason, decode, left + token + right)

    def nested(n):
        return b"[" * n + b"0" + b"]" * n

    for field in ("input", "metadata", "fields", "details", "value", "result", "signal"):
        def payload(n):
            raw = nested(n)
            if field in ("metadata", "fields", "details"):
                raw = b'{"k":' + nested(n - 1) + b"}"
            authored(decode(b'{"' + field.encode() + b'":' + raw + b"}")[field])

        triplet(64, "authored-depth", payload)

    def document(n):
        return decode(b'{"result":' + nested(n - 1) + b"}")["result"]

    triplet(128, "document-depth", document)
    for n in (127, 128):
        rejects("authored-depth", authored, document(n))
