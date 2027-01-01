"""Raw spelling, depth and closed local descriptor controls."""

import re
from hashlib import sha256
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


def pinned(raw, pin, read):
    require(sha256(raw).hexdigest() == pin, "INTEGRITY")
    return read(raw)


def m1_spellings(probe):
    invalid = {
        "duplicate": "duplicate", "exponent": "unsafe", "exponent-upper": "unsafe",
        "high-surrogate": "surrogate",
        "low-surrogate": "surrogate", "negative-zero": "negative-zero",
        "non-bmp-duplicate": "duplicate", "overflow": "unsafe", "rounded": "rounded",
        "trailing": "syntax", "unsafe": "unsafe", "utf8": "utf8",
        "bom": "syntax", "underflow": "rounded",
    }
    folder = M1 / "vectors/reject"
    require(len(invalid) == 14 and {p.stem for p in folder.glob("*.raw")} == invalid.keys(), "negative-set")
    require((folder / "exponent.raw").read_bytes() == b"1e20\n"
            and (folder / "exponent-upper.raw").read_bytes() == b"1e21\n", "exponent-bytes")
    require((folder / "utf8.raw").read_bytes() == b'"\xc3("\n', "utf8-bytes")
    require((folder / "bom.raw").read_bytes().startswith(b"\xef\xbb\xbf"), "bom-bytes")
    require((folder / "underflow.raw").read_bytes().strip() == b"1e-400", "underflow-bytes")
    require((folder / "trailing.raw").read_bytes() == b"{}[]\n", "trailing-bytes")
    errors = [(reason, (folder / (key + ".raw")).read_bytes()) for key, reason in invalid.items()]
    # Require a decoding failure before any schema check. Exercise the same
    # bytes inside M1's literal selector, including LF, before local envelopes.
    doc = decode((M1 / "descriptor.json").read_bytes())
    doc["contract"]["workflows"]["check"]["steps"][0]["input"] = dict(kind="literal", value=None)
    left, right = canonical(doc).split(b'"value":null')

    def literal_value(raw):
        document = left + b'"value":' + raw + right
        parsed = pinned(document, sha256(document).hexdigest(), decode)
        return parsed["contract"]["workflows"]["check"]["steps"][0]["input"]["value"]

    for reason, raw in errors:
        rejects(reason, decode, raw)
        rejects(reason, literal_value, raw)
    bom = b"\xef\xbb\xbf" + canonical(doc)
    rejects("syntax", pinned, bom, sha256(bom).hexdigest(), decode)

    # U+2028 in the last answer is data, not a line separator.
    answers = (M1 / "vectors/canonical.raw").read_bytes().split(b"\n")
    require(probe["canonical"]["lines"] == {"order": 12, "order-equivalent": 12, "escapes": 13},
            "answer-lines")
    order = (M1 / "vectors/order.raw").read_bytes()
    equivalent = (M1 / "vectors/order-equivalent.raw").read_bytes()
    changed = order.replace(b"0.1,", b"0.10,").replace(b"1e-7,0.000001", b"10e-8,1.00e-6")
    changed = changed.replace(b"9007199254740991,", b"9007199254740991.0,")
    require(len(equivalent) == 131 and equivalent.endswith(b"\n") and equivalent == changed, "equivalent-bytes")
    literal = probe["order-equivalent"]["extraLiteral"]
    require(literal == dict(inputUtf8="[1.0,1e2,1.50]", canonicalUtf8="[1,100,1.5]"), "literal-input")
    accepted = [(order, answers[11]), (equivalent, answers[11]),
                (literal["inputUtf8"].encode(), literal["canonicalUtf8"].encode()),
                ((M1 / "vectors/escapes.raw").read_bytes(), answers[12])]
    for raw, expected in accepted:
        require(canonical(literal_value(raw)) == expected, "literal-bytes")
    return accepted, errors


def local_spellings():
    # Keep the local 1e21 token without LF as a separate spelling.
    errors = []
    for line in (LOCAL / "rejected.raw").read_bytes().splitlines():
        reason, raw = line.split(b" ", 1)
        errors.append((reason.decode(), raw))
    accepted = [line.split(b" ", 1) for line in (LOCAL / "accepted.raw").read_bytes().splitlines()]
    require(len(accepted) == 4 and len(errors) == 15
            and ("unsafe", b"1e21") in errors, "raw-inventory")
    return accepted, errors
