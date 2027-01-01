"""Only reviewed data and standard library primitives enter this oracle."""
import base64
from decimal import Decimal, InvalidOperation
import hashlib
import json
import math
from pathlib import Path
import re
import stat
import subprocess


HERE = Path(__file__).resolve().parent
SUITE = HERE.parent
SAFE = 9007199254740991
MIB = 1 << 20
CASE_BUNDLE_SHA = "fafa8ebb54b82c6684818b66de33d005d9ebd6c37cef503826dda741b0fca6bf"


class Violation(Exception):
    """An assertion ID, never a copy of the offending value."""


def require(condition, rule):
    if not condition:
        raise Violation(rule)


def integer(n, rule, low=1, high=SAFE):
    require(type(n) is int and low <= n <= high, rule)
    return n


def number(s):
    v = float(s)
    require(math.isfinite(v) and not (v == 0 and s.startswith("-")), "number")
    require(Decimal(s) == Decimal(repr(v)), "rounded")
    if v.is_integer():
        return integer(int(v), "unsafe-integer", -SAFE)
    return v


def unique(items):
    result = dict(items)
    require(len(result) == len(items), "duplicate-key")
    return result


def decoded(raw):
    def validate(obj, depth):
        if type(obj) is str:
            obj.encode("utf8")
        elif isinstance(obj, (dict, list)):
            require(depth < 128, "depth")
            if isinstance(obj, dict):
                for key in obj:
                    key.encode("utf8")
                obj = obj.values()
            for child in obj:
                validate(child, depth + 1)

    try:
        value = json.loads(raw.decode("utf8"), object_pairs_hook=unique,
                           parse_int=number, parse_float=number, parse_constant=number)
        validate(value, 0)
        return value
    except (ValueError, RecursionError, OverflowError, InvalidOperation):
        raise Violation("bad-json") from None


def canonical(obj):
    def key_order(k):
        if re.fullmatch(r"0|[1-9][0-9]{0,9}", k) and int(k) < 4294967295:
            return (0, int(k))
        return (1, k.encode("utf-16-be"))

    def write(v):
        if type(v) is dict:
            return "{" + ",".join(write(k) + ":" + write(v[k])
                                  for k in sorted(v, key=key_order)) + "}"
        if type(v) is list:
            return "[" + ",".join(map(write, v)) + "]"
        if type(v) is float:
            text = repr(v)
            if abs(v) >= 1e-6:
                return format(Decimal(text), "f")
            return text.replace("e-0", "e-")
        return json.dumps(v, ensure_ascii=False, allow_nan=False)

    return write(obj).encode()


def same(actual, expected, rule):
    # Python equality would quietly accept false == 0 and true == 1.
    require(canonical(actual) == canonical(expected), rule)


def packed(obj):
    raw = canonical(obj)
    integer(len(raw), "control-length", high=65536)
    return len(raw).to_bytes(4) + raw


def frames(raw, limit=MIB):
    pos = 0
    while pos < len(raw):
        size = int.from_bytes(raw[pos:pos+4])
        integer(size, "frame-length", high=limit)
        pos += 4
        require(pos + size <= len(raw), "short-frame")
        yield decoded(raw[pos:pos+size])
        pos += size


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def measured(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= 256 * MIB, "payload")
    with path.open("rb") as src:
        return dict(bytes=info.st_size, sha256=hashlib.file_digest(src, "sha256").hexdigest())


def bundle(base, files):
    digest = hashlib.sha256()
    for name in sorted(files, key=str.encode):
        path = base / name
        require(stat.S_ISREG(path.lstat().st_mode), "source-member")
        raw = path.read_bytes()
        digest.update(name.encode() + b"\0" + str(len(raw)).encode() + b"\0" + raw)
    return digest.hexdigest()


def inventory():
    def git(base, *args):
        return subprocess.check_output(["git", *args], cwd=base, timeout=10)

    def tracked(base, path):
        return git(base, "ls-tree", "-r", "-z", "--name-only", "HEAD", "--", path).decode().split("\0")[:-1]

    files = REGISTRY["suiteFiles"] + tracked(SUITE, "vectors")
    cases = bundle(SUITE, files)
    require(cases == CASE_BUNDLE_SHA and len(files) == len(set(files)) == 32, "case-bundle-lock")
    driver = bundle(HERE, tracked(HERE, "."))
    # The gate measures suiteSha256 over its complete oracle, including the
    # commands, witness and peers. The case bundle alone cannot certify it.
    commit = git(HERE, "rev-parse", "HEAD").decode().strip()
    return dict(commit=commit, caseBundleCommit=commit,
                caseBundleSha256=cases, driverSha256=driver, caseBundleFiles=len(files))


def read(name):
    return decoded((SUITE / name).read_bytes())


REGISTRY = read("profiles.json")
MANIFEST = read("timer-replay-01.json")
VERIFICATION = MANIFEST["verification"]
PROFILE = REGISTRY["profiles"][MANIFEST["profile"]]
TRIALS = read(PROFILE["trialMatrix"])
SCHEDULES = read(PROFILE["schedules"])
VECTORS = read("vectors/ids.json")["vectors"]
WATCHDOG = MANIFEST["watchdogMs"] / 1000
CALLER = {"metadata": {}}
STEPS = ["capture", "wait", "verify"]


def actions(recipe):
    def expand(actions, seen):
        for action in actions:
            if action.startswith("@"):
                ref = action[1:]
                require(ref in SCHEDULES["sequences"] and ref not in seen, "schedule-reference")
                yield from expand(SCHEDULES["sequences"][ref], seen | {ref})
            else:
                yield action
    return list(expand(recipe, set()))


def schedule(case, trial):
    return actions(SCHEDULES["cuts"][case][trial])


def matrix(release, promotion):
    same(TRIALS["seeds"], [1], "seed")
    cases = PROFILE["required"] + (PROFILE["promotion"] if promotion else [])
    cells = set()
    for case in cases:
        recipe = TRIALS["cases"][case]
        require(recipe and set(recipe) <= {"instrumented", "both"}, "case-recipe")
        for mode, trials in recipe.items():
            require(trials, "empty-trials")
            if mode == "instrumented" and release:
                continue
            for trial in trials:
                require((case, trial) not in cells, "duplicate-trial")
                cells.add((case, trial))
    for case, cut in SCHEDULES["cuts"].items():
        for trial in cut:
            require(schedule(case, trial), "empty-cut")
    counts = TRIALS["counts"]["withPromotion" if promotion else "required"]
    require(len(cases) == counts["cases"] and
            len(cells) == counts["release" if release else "instrumented"], "matrix-size")
    return cells


def identity_row(domain, prefix, preimage):
    body = canonical(preimage)
    digest = hashlib.sha256(domain.encode() + b"\0" + body).digest()
    suffix = base64.urlsafe_b64encode(digest).decode().rstrip("=")
    return dict(canonicalHex=body.hex(), sha256=digest.hex(), id=prefix+"_"+suffix)


def identity(name, preimage):
    row = next(v for v in VECTORS if v["name"] == name)
    return identity_row(row["domain"], row["id"].partition("_")[0], preimage)["id"]


def coordinates(index):
    return dict(stepId=STEPS[index], stepIndex=index)


class IDs:
    def __init__(self, descriptor, name):
        self.preimages = {}

        def bind(key, obj):
            self.preimages[key] = obj
            return identity(key, obj)

        contract = descriptor["contract"]
        self.app = contract["appId"]
        self.name = name
        self.revision = bind("revision", dict(
            kind="portableRevision", schemaVersion=1, contract=contract,
            descriptorVersion=descriptor["descriptorVersion"],
            engine=descriptor["engine"], inputs=descriptor["inputs"]))
        self.definition = contract["workflows"]["check"]
        self.delay = self.definition["steps"][1]["delayMs"]
        self.plan = bind("plan", dict(kind="workflowPlan", schemaVersion=1,
                             appId=self.app, revisionId=self.revision,
                             workflowId="check", definition=self.definition))
        self.run = bind("run", dict(appId=self.app, idempotencyKey=name))
        self.scope = dict(appId=self.app, runId=self.run, revisionId=self.revision)
        self.cont = {}
        self.inv = {}
        for i, step in enumerate(STEPS):
            activation = dict(runId=self.run, planId=self.plan, **coordinates(i))
            self.cont[i] = bind(step + "-continuation", activation)
            if i == 1:
                self.timer = bind("timer", activation)
            else:
                self.inv[i] = bind(step + "-invocation", dict(activityId=step,
                                       continuationId=self.cont[i], runId=self.run,
                                       **coordinates(i)))
                self.preimages[step+"-attempt"] = self.attempt_input(i, 1)

    def attempt_input(self, index, generation):
        return dict(runId=self.run, invocationId=self.inv[index], generation=generation)

    def attempt(self, index, generation=1):
        return identity(STEPS[index]+"-attempt", self.attempt_input(index, generation))

    def rows(self, link=None):
        inputs = [self.preimages[v["name"]] for v in VECTORS[:11]]
        inputs.extend(read("vectors/"+name+".raw") for name in ("order", "escapes"))
        rows = [identity_row(v["domain"], v["id"].partition("_")[0], obj)
                for v, obj in zip(VECTORS, inputs, strict=True)]
        if link is not None:
            index = link["row"]-1
            changed = identity_row(link["domain"], link["prefix"], {**inputs[index], **link["replace"]})
            require(all(changed[key] != rows[index][key] for key in ("sha256", "id")), "link-distinct")
            rows[index] = changed
        return rows


def validate_inputs():
    same(MANIFEST["commands"], {
        "start": ["wharfie", "start", "check", "--name", "N", "--json", "--", "P"],
        "inspect": ["wharfie", "inspect", "--name", "N", "--json"],
        "worker": ["wharfie", "worker", "--slots", "1", "--json"],
        "takeover": ["wharfie", "worker", "--slots", "1", "--takeover", "E", "--json"],
        "drain": ["wharfie", "drain", "--epoch", "E", "--json"],
        "output": ["wharfie", "output", "--name", "N", "--confirm-sensitive-output", "--json"],
    }, "operator-argv")
    lines = (SUITE / "vectors/canonical.raw").read_bytes().split(b"\n")
    if not lines[-1]:
        lines.pop()
    for raw, row in zip(lines, VECTORS, strict=True):
        require(sha(row["domain"].encode() + b"\0" + raw) == row["sha256"], "vector-digest")
        require(identity(row["name"], decoded(raw)) == row["id"], "vector-id")
    ids = IDs(read("descriptor.json"), "check")
    same(ids.rows(), [dict(canonicalHex=line.hex(), sha256=v["sha256"], id=v["id"])
                      for line, v in zip(lines, VECTORS, strict=True)], "fixed-rows")
    same([ids.revision, ids.plan, ids.run, ids.cont[0], ids.inv[0], ids.attempt(0),
          ids.cont[1], ids.timer, ids.cont[2], ids.inv[2], ids.attempt(2)],
         [v["id"] for v in VECTORS[:11]], "identity-01")
    codec = SCHEDULES["probes"]["codec-01"]
    for name, line in codec["canonical"]["lines"].items():
        require(canonical(read(f"vectors/{name}.raw")) == lines[line-1], "codec-" + name)
    extra = codec["order-equivalent"]["extraLiteral"]
    require(canonical(decoded(extra["inputUtf8"].encode())) == extra["canonicalUtf8"].encode(),
            "codec-number")
    negatives = list((SUITE / "vectors/reject").glob("*.raw"))
    require(len(negatives) == 14 and len(lines) == 13, "codec-count")
    for bad in negatives:
        try:
            decoded(bad.read_bytes())
        except Violation:
            continue
        raise Violation("codec-rejection")
    for row in MANIFEST["files"].values():
        data = row["utf8"].encode()
        require(len(data) == row["bytes"] and sha(data) == row["sha256"], "input-bytes")


def fingerprint(path, label):
    data = MANIFEST["files"][label]["utf8"].encode()
    return dict(path=str(path), bytes=len(data), sha256=sha(data))
