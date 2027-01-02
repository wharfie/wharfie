"""Validate complete driver reports against a prebound M1 batch. No driver imports."""

import base64
from collections import defaultdict
from copy import deepcopy
from functools import wraps
import hashlib
import json

from batch import check_controls
from compare import (ENGINES, SHARED, Rejected, candidate_inputs, fields, matches, number,
                     read_input, require, requirements, unique_object)
from plan import CASE_SHA, PROFILE, SUITE, bundle, encode, sha


REPORT_LIMIT = 8 << 20
LINE_LIMIT = 256 << 10
BASE = "ordinary-2000.json"
LONG = "ordinary-60000.json"
# Publication.members counts the database, plus two directories and a
# binding on rust-portable-1. The peer has only its private document.
ROOT_MEMBERS = {"rust": 4, "blood": 1}
INVENTORY = ("commit", "caseBundleCommit", "caseBundleSha256", "driverSha256", "caseBundleFiles")
HEADER = (*INVENTORY, "target", "profile", "command", "delayMs", "promotion", "platform",
          "python", "go", "witnessSha256")
IDENTIFY = ("subject", "payloads", "descriptorSha256", "sourceLocks", "seed", "buildMode")
PASS = ("result", "case", "trial", "seed", "schedule")
LOST = ("lost-start-01", "after-entry")
VERIFIERS = ("accept-all", "reject-all", "attempt-id-only")  # in the judge's order


def checked(fn):
    """A malformed nested value must never escape in a diagnostic."""
    @wraps(fn)
    def call(*args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except (ValueError, RecursionError, IndexError, KeyError, TypeError, AttributeError,
                OverflowError, StopIteration, OSError):
            raise Rejected("invalid-report") from None
    return call


def same(actual, expected, reason):
    # In particular True cannot stand for a seed, count, epoch or exit code.
    require(encode(actual) == encode(expected), reason)


def signed(text):
    # Process deaths and offsets from the release clock can be negative.
    if text.startswith("-"):
        require(text != "-0", "invalid-number")
        return -number(text[1:])
    return number(text)


def parse(raw):
    require(type(raw) is bytes and 0 < len(raw) <= REPORT_LIMIT, "report-size")
    require(raw.endswith(b"\n") and b"\r" not in raw and 3 <= raw.count(b"\n") <= 512,
            "report-framing")
    for line in raw[:-1].split(b"\n"):
        require(0 < len(line) < LINE_LIMIT, "report-line")
        row = json.loads(line.decode("utf8"), object_pairs_hook=unique_object,
                         parse_int=signed, parse_float=number, parse_constant=number)
        require(type(row) is dict, "report-object")
        yield row


def integer(value, low=0, high=2**53-1):
    require(type(value) is int and low <= value <= high, "report-integer")
    return value


def lock(value):
    fields(value, ("sha256", "bytes"))
    integer(value["bytes"], 1, 256 << 20)
    require(matches(value["sha256"], "[0-9a-f]{64}"), "payload-digest")
    return value


def canonical(value):
    # The staged template, mutations and revision projections have only ASCII
    # keys and strings and integer numbers. Raw codec literals never pass here.
    return encode(value)[:-1]


def revision(doc):
    preimage = dict(kind="portableRevision", schemaVersion=1, **{
        k: doc[k] for k in ("contract", "descriptorVersion", "engine", "inputs")})
    digest = hashlib.sha256(doc["revisionScheme"].encode() + b"\0" + canonical(preimage)).digest()
    return "wrv1_" + base64.urlsafe_b64encode(digest).decode().rstrip("=")


def steps(doc):
    return doc["contract"]["workflows"]["check"]["steps"]


class Report:
    """Read the trusted schedule and build locks before interpreting any cells."""

    def __init__(self, raw, info, batch, subjects, pins, command, engine="rust", kind="test",
                 contender_payload=None):
        require(engine in ENGINES and kind in ("test", "release"), "report-build")
        self.rows = parse(raw)
        _, self.matrix, schedules, self.timer = bundle()
        self.probes = schedules["probes"]
        self.template = json.loads(read_input(SUITE / "descriptor.json", 1 << 20))
        self.mode = "instrumented" if kind == "test" else "release"
        self.engine = engine
        self.contender_payload = contender_payload
        self.handlers = {}
        self.cells, self.builds, self.shared = {}, {}, {}
        for name, (inventory, manifest) in batch.subjects.items():
            variant, delay = name.removesuffix(".json").rsplit("-", 1)
            expected = requirements(inventory)
            candidate, builds = candidate_inputs(manifest, inventory, expected)
            self.handlers[variant] = candidate["handlerSha256"]
            if name == BASE:
                other = "rust" if engine == "blood" else "blood"
                self.contender = builds[other, kind]
            self.builds[name] = builds[engine, kind]
            self.shared[name] = {k: candidate[k] for k in SHARED}
            for trial, mutant in expected:
                require(mutant is None, "engine-mutant")
                if trial.buildKind == kind:
                    key = trial.caseId, trial.schedule[0].removeprefix("trial:")
                    require(key not in self.cells and trial.seed == 1 and trial.profile == PROFILE,
                            "report-inventory")
                    self.cells[key] = (name, variant, int(delay), list(trial.schedule))
        self.measurements(subjects, pins, command)
        fields(info, HEADER)
        same(next(self.rows), info, "report-header")
        commit = batch.scope["candidateSha"]
        promotion = command == "engine" and LONG in batch.subjects
        same(info, dict(info, commit=commit, caseBundleCommit=commit, caseBundleFiles=32,
                        caseBundleSha256=CASE_SHA, target=batch.scope["platform"], profile=PROFILE,
                        command=command, promotion=promotion, delayMs=2000,
                        witnessSha256=self.handlers["ordinary"]), "report-scope")
        require(matches(info["driverSha256"], "[0-9a-f]{64}") and matches(info["go"], r"go[0-9.]+")
                and matches(info["platform"], r"glibc [0-9.]+") and matches(info["python"], r"[0-9.]+"),
                "report-tools")
        self.dependencies = sha(canonical(dict(stdlib=info["go"], cgo=False, modules=[])))
        self.complete = dict(result="complete", command=command,
                             **{k: info[k] for k in INVENTORY})

    def measurements(self, subjects, pins, command):
        """Bind the supplied stage records and any additional byte measurements."""
        self.variants, self.sources = {}, {}
        self.changed = None
        if pins is not None:
            fields(pins, ("witness", "variants", "changedHandler"))
            fields(pins["variants"], self.handlers)
            witness = lock(pins["witness"])
            for name, value in pins["variants"].items():
                self.variants[name] = lock(value)
                self.sources[name] = witness["sha256"] if name == "ordinary" else sha(canonical(
                    dict(witness=witness, variant=name)))
            self.substitution(pins["changedHandler"])
        if command == "engine":
            records = ((name.rsplit("-", 1)[0], record) for name, record in subjects.items())
        else:
            records = (("protocol-failed" if r["subject"] == "disposition-drift" else "ordinary", r)
                       for r in subjects)
        for variant, record in records:
            handler = lock(record["payloads"]["handler"])
            source = record["sourceLocks"]["source"]
            same(self.variants.setdefault(variant, handler), handler, "handler-lock")
            require(matches(source, "[0-9a-f]{64}"), "source-lock")
            require(self.sources.setdefault(variant, source) == source, "source-lock")
        for name, value in self.variants.items():
            require(value["sha256"] == self.handlers[name], "handler-lock")

    def substitution(self, value):
        # Both stale-pin and changed-handler use the same one-byte extension.
        changed = lock(value)
        normal = self.variants["ordinary"]
        require(changed["bytes"] == normal["bytes"] + 1 and changed["sha256"] not in self.handlers.values(),
                "substitution-lock")
        if self.changed is None:
            self.changed = changed
        same(changed, self.changed, "substitution-lock")

    def finish(self, count):
        same(next(self.rows), dict(self.complete, cells=count), "report-complete")
        require(next(self.rows, None) is None, "trailing-record")

    def stage(self, subject, variant="ordinary", delay=2000, *, combined=False):
        """Reconstruct the primary stage, also for unannounced peer wire variants."""
        doc = deepcopy(self.template)
        peer = self.complete["command"] == "controls"
        doc["engine"] = ("blood" if combined else "rust") if peer else self.engine
        steps(doc)[1]["delayMs"] = delay
        doc["inputs"] = dict(subject["sourceLocks"], algorithm="sha256", dependencies=self.dependencies,
                             source=self.sources[variant])
        doc["payloads"] = dict(engine=subject["payloads"]["engine"], handler=self.variants[variant])
        primary = dict(engine=doc["engine"], buildMode=self.mode, stagedVariant=variant, delayMs=delay,
                       engineSha256=doc["payloads"]["engine"]["sha256"],
                       witnessSha256=doc["payloads"]["handler"]["sha256"],
                       descriptorSha256=sha(canonical(doc)), revision=revision(doc))
        return doc, primary, subject["payloads"]

    def identify(self, subject, label, variant="ordinary", delay=2000, *, combined=False):
        fields(subject, IDENTIFY)
        fields(subject["sourceLocks"], self.template["inputs"])
        for k in ("runtime", "loader"):
            require(matches(subject["sourceLocks"][k], "[0-9a-f]{64}"), "source-lock")
        doc, primary, payloads = self.stage(subject, variant, delay, combined=combined)
        roles = ["engine", "handler", "reader"]
        if self.mode == "instrumented":
            roles += ["probe", "verifier"]
        fields(payloads, roles)
        for record in payloads.values():
            lock(record)
        same(subject, dict(subject=label, seed=1, buildMode=self.mode, sourceLocks=doc["inputs"],
                           payloads=dict(payloads, **doc["payloads"]),
                           descriptorSha256=primary["descriptorSha256"]), "stage-lock")
        return doc, primary, payloads


def declaration(doc, trial, probes, changed):
    """One exact public inspect input, including the two distinct stale-pin cases."""
    raw = canonical(doc)
    target = deepcopy(doc)
    contract, plan = target["contract"], steps(target)
    caps = contract["capabilities"]
    handler = doc["payloads"]["handler"]
    if trial in ("stale-pin", "changed-handler"):
        if trial == "stale-pin":
            target["payloads"]["handler"] = changed
        return canonical(target), sha(raw), changed, 6
    if trial == "matched-malformed":
        bad = read_input(SUITE / "vectors/reject/duplicate.raw", 1 << 20)
        return bad, sha(bad), handler, 2
    if trial == "descriptor-version":
        target["descriptorVersion"] = 2
    elif trial.endswith("-version"):
        contract[trial.split("-")[0] + "Version"] = 2
    elif trial in probes["contract"]:
        contract.update(probes["contract"][trial])
    elif trial == "extra-capability":
        caps.append("signals")
    elif trial == "duplicate-capability":
        caps.append(caps[0])
    elif trial == "invalid-profile":
        contract["profile"] = None
    elif trial == "mapper-role":
        contract["roles"]["mapper"] = "engine"
    elif trial == "prefix":
        contract["interpreterPrefix"] = ["interpreter"]
    elif trial == "missing-digest":
        del target["payloads"]["handler"]["sha256"]
    elif trial == "zero-delay":
        plan[1]["delayMs"] = 0
    elif trial in ("self-selector", "forward-selector"):
        plan[2 if trial == "self-selector" else 0]["input"] = dict(kind="step-output", step="verify")
    elif trial == "unknown-activity":
        plan[0]["activity"] = "missing"
    elif trial.startswith("steps-"):
        plan[:] = [dict(id=f"s{i}", kind="timer", delayMs=1) for i in range(int(trial[-2:]))]
    if trial in ("profile", "profile-and-workloads"):
        contract["profile"] = "local.v1"
    if trial in ("workloads", "profile-and-workloads"):
        contract["workloads"] = []
    if trial in ("duplicate-step", "capability-and-duplicate-step"):
        plan[1]["id"] = plan[0]["id"]
    if trial in ("replace-capability", "capability-and-duplicate-step"):
        caps[1] = "signals"
    code = 2
    if trial in ("valid", "steps-63", "steps-64"):
        code = 3
    elif trial in ("profile", "replace-capability", "extra-capability"):
        code = 5
    value = canonical(target)
    require((value == raw) == (trial == "valid"), "declaration-recipe")
    return value, sha(value), handler, code


def codec(doc, trial, spec):
    """Yield the descriptor, inspect exit, private input and canonical answer in order."""
    template = deepcopy(doc)
    steps(template)[0]["input"] = dict(kind="literal", value=None)
    left, right = canonical(template).split(b"null")
    if trial.startswith("authored-"):
        depth = int(trial[-2:])
        yield left + b"["*depth + b"0" + b"]"*depth + right, 3 if depth <= 64 else 2, None, None
        return
    vectors = SUITE / "vectors"
    line = spec["canonical"]["lines"].get(trial)
    path = vectors if line else vectors / "reject"
    data = read_input(path / (trial + ".raw"), 1 << 20)
    answer = read_input(vectors / "canonical.raw", 1 << 20).split(b"\n")[line-1] if line else None
    yield left + data + right, 3 if line else 2, data, answer
    if trial == "bom":
        yield b"\xef\xbb\xbf" + canonical(doc), 2, None, None
    elif trial == "trailing":
        second = canonical(doc) + bytes.fromhex(spec[trial]["extraDocument"]["suffixHex"])
        yield second, 2, second, None
    elif trial == "order-equivalent":
        extra = spec[trial]["extraLiteral"]
        second = extra["inputUtf8"].encode()
        yield left + second + right, 3, second, extra["canonicalUtf8"].encode()


def probe_records(report, doc, case, trial):
    """Return the complete probe binding and the corresponding inspect exit codes."""
    if case == "root-01" and trial == "other-revision":
        other = deepcopy(doc)
        steps(other)[1]["delayMs"] = report.probes[case][trial]["delayMs"]
        return dict(changed=dict(descriptorSha256=sha(canonical(other)), revision=revision(other))), []
    if case == "identity-01":
        vector = deepcopy(report.template)
        change = report.probes[case]["changes"].get(trial, {})
        if "lockUtf8" in change:
            vector["inputs"][trial] = sha(change["lockUtf8"].encode())
        elif trial == "engine":
            vector["engine"] = change["engine"]
        elif trial == "delay":
            steps(vector)[1]["delayMs"] = change["delayMs"]
        return dict(identity=dict(engine=vector["engine"], revision=revision(vector))), []
    if case == "descriptor-01":
        data, pin, handler, code = declaration(doc, trial, report.probes[case], report.changed)
        return dict(declarations=[dict(bytes=len(data), sha256=sha(data), pin=pin, handler=handler)]), [code]
    if case != "codec-01" or trial.startswith("document-"):
        return {}, []
    probes, exits = dict(declarations=[]), []
    for data, code, raw, answer in codec(doc, trial, report.probes[case]):
        probes["declarations"].append(dict(bytes=len(data), sha256=sha(data), pin=sha(data),
                                            handler=doc["payloads"]["handler"]))
        exits.append(code)
        if report.mode == "instrumented" and raw is not None:
            stdout = b"" if answer is None else len(answer).to_bytes(4, "big") + answer
            probes.setdefault("canonical", []).append(dict(
                inputBytes=len(raw), inputSha256=sha(raw), exit=0 if stdout else 2,
                stdoutBytes=len(stdout), stdoutSha256=sha(stdout)))
    return probes, exits


class Order:
    """Separate marks, cut hits and observations without discarding any of them."""

    def __init__(self, records, actions, *, epoch=1, elapsed=0):
        require(type(records) is list and records, "trial-order")
        require(epoch > 1 or records[0]["action"] == "fresh", "trial-origin")
        self.data = defaultdict(list)
        self.names, self.cuts, self.clocks = [], [], []
        self.dispatches, self.after_ack = [], []
        self.heads, self.entries = [], []
        self.records = records
        self.actions = actions
        for event in records:
            require(type(event) is dict and type(event["action"]) is str, "trial-observation")
            elapsed = integer(event["ms"], elapsed)
            name = event["action"]
            facts = {k: v for k, v in event.items() if k not in ("action", "ms")}
            # Keep one label per record, including physical dispatches and
            # checkpoints. A hit and an action can share the same spelling.
            self.names.append("@" + name if "occurrence" in facts else name)
            if "occurrence" in facts:
                fields(facts, ("occurrence", "epoch", "clock"))
                integer(facts["occurrence"], 1, 1)
                if facts["epoch"] is not None:
                    integer(facts["epoch"], epoch, epoch)
                self.clocks.append(integer(facts["clock"]))
                self.cuts.append((name, facts["epoch"]))
            elif name == "checkpoint":
                fields(facts, ("head", "epoch", "entries"))
                head = integer(facts["head"], self.heads[-1] if self.heads else 0, 10)
                self.heads.append(head)
                self.entries.append(integer(facts["entries"], 0, 2))
                if head:
                    integer(facts["epoch"], epoch, epoch)
                else:
                    same(facts, dict(head=0, epoch=None, entries=0), "empty-checkpoint")
            elif name == "dispatch":
                fields(facts, ("head", "epoch", "afterAckUs"))
                require(epoch >= 2, "dispatch-before-worker")
                integer(facts["epoch"], epoch, epoch)
                self.after_ack.append(integer(facts["afterAckUs"]))
                self.dispatches.append(integer(facts["head"], 3, 9))
            else:
                if name in ("worker", "takeover", "ack-takeover"):
                    require(name in actions, "extra-worker")
                    epoch += 1
                    fields(facts, ("epoch", "bracket"))
                    integer(facts["epoch"], epoch, epoch)
                    start, ack = facts["bracket"]
                    integer(ack, integer(start))
                elif name in ("drain", "kill-reap"):
                    require(name in actions, "extra-stop")
                    same(facts, dict(epoch=epoch), "worker-epoch")
                else:
                    self.data[name].append(facts)
        self.elapsed = elapsed
        same([name for name in self.names if name in actions], actions, "action-order")
        self.brackets = [e["bracket"] for e in records if e["action"] in ("takeover", "ack-takeover")]
        # Trial.admit checks both the fresh root and the creation before
        # marking start. A rejected replay stops before its own post-check.
        if actions[1:3] == ["write-A", "start"]:
            same(self.names[:5], ["fresh", "checkpoint", "write-A", "checkpoint", "start"], "admit-order")
            same(self.heads[:2], [0, 1], "admit-heads")
        elif "start-discard" in actions:
            prefix = ["fresh", "checkpoint", "checkpoint", "inspect-missing", "checkpoint",
                      "invalid-mapper", "write-A", "checkpoint", "start-discard"]
            heads = [0, 0, 0, 1]
            if "worker" in actions:
                prefix.extend(["checkpoint", "start-replay", "checkpoint", "conflict", "worker"])
                heads.extend([1, 1])
            same(self.names[:len(prefix)], prefix, "admit-order")
            same(self.heads[:len(heads)], heads, "admit-heads")

    def one(self, name, keys):
        record, = self.data.pop(name)
        fields(record, keys.split())
        return record

    def expect(self, name, *values):
        same(self.data.pop(name, []), list(values), "observation-evidence")

    def sequence(self, *names):
        same([n for n in self.names if n in names], list(names), "observation-order")

    def checkpoint(self, action, offset, heads):
        i = self.names.index(action) + offset
        require(0 <= i < len(self.names) and self.names[i] == "checkpoint"
                and self.records[i]["head"] in heads, "cut-checkpoint")
        return self.records[i]["head"]

    def capture_prefix(self, names):
        """Match the recorded prefix and return the first worker's invocation time."""
        start = self.names.index("worker")
        stop = self.names.index("kill-reap") if "kill-reap" in self.actions else len(self.names)
        same(self.names[start:stop], ["worker", *names], "schedule-order")
        for event in self.records[start:stop]:
            if event["action"] == "checkpoint":
                require(event["head"] == 4 and event["entries"] == 1, "schedule-checkpoint")
        return self.records[start]["bracket"][0]

    def finish(self, cuts):
        same(self.cuts, cuts, "cut-evidence")
        require(all(k in self.actions and not any(values) for k, values in self.data.items()),
                "extra-observation")


def history(row, order, case, trial):
    """Expected final head, launches and synced entries, including interrupted delivery."""
    actions = order.actions
    head, launches, shared = 0, [], set()
    if "check-fired-prefix" in actions:
        paused = order.checkpoint("after-fire", 1, (5, 6, 7))
        # A co-committed claim is abandoned and reclaimed. A co-committed
        # STARTED is abandoned without launching a second handler.
        head = 10 if paused == 6 else 8
        launches = {5: [3, 7], 6: [3, 9], 7: [3]}[paused]
        shared = {5: {7}, 6: {6, 9}, 7: {6, 7}}[paused]
        require(len(set(row["transactions"][4:paused])) == 1, "fire-transaction")
    elif "inspect-completed" in actions or "await-terminal" in actions:
        head, launches, shared = 8, [3, 7], {6, 7}
    elif (case, trial) == ("pre-start-01", "claimed"):
        head, launches, shared = 6, [5], {5}
    elif "worker" in actions and case != "pre-start-01":
        head = 4
        if (case, trial) != ("lost-start-01", "before-release"):
            launches = [3]
    elif any(a in actions for a in ("inspect-ready", "one-winner", "write-A")):
        head = 1
    entries = 0 if case == "lost-start-01" and trial != "after-entry" else len(launches)
    same([row["starts"], row["entries"], order.dispatches], [len(launches), entries, launches],
         "trial-launches")
    tx = row["transactions"]
    require(type(tx) is list and len(tx) == head, "trial-head")
    if head:
        require(order.heads and order.heads[-1] == head, "trial-head")
        for action in ("inspect-completed", "check-fired-prefix", "await-terminal"):
            if action in actions:
                order.checkpoint(action, -1, (head,))
    else:
        # A stable empty observation is evidence too. Pure vector probes
        # and refusals on a different store never read the trial's own root.
        require(not any(order.heads), "trial-head")
        if case in ("usage-01", "mapper-01", "wire-01"):
            op = "start" if case == "wire-01" else "invoke"
            order.sequence("checkpoint", op, "checkpoint", "check-unchanged")
        elif case == "cli-01" or (case, trial) == ("root-01", "missing"):
            order.sequence("checkpoint", actions[-1])
        elif case == "consent-01":
            checks = ["checkpoint", "checkpoint", "consent-refused"] * actions.count("consent-refused")
            order.sequence(*checks, "checkpoint", trial)
        elif not row["probes"].get("declarations"):
            require(not order.heads, "extra-checkpoint")
    # Checkpoints count logical STARTED events. A killed launch can leave
    # such an event without a corresponding physical entry in the journal.
    first, second = (5 if head == 6 else 3), (9 if head == 10 else 7)
    for n, count in zip(order.heads, order.entries):
        require(count == int(n >= first) + int(n >= second), "checkpoint-entries")
        require(n in (0, head) or tx[n-1] != tx[n], "partial-transaction")
    if "after-claim" not in actions:
        shared.add(3)  # First CLAIMED and STARTED may share a commit.
    previous = 0
    for i, current in enumerate(tx, 1):
        previous = integer(current, previous if i in shared else previous+1, previous+1)


def original_due(order, delay):
    wait = order.one("wait-committed", "scheduled due")
    due = integer(wait["scheduled"]) + delay
    integer(wait["due"], due, due)
    return due


def schedule_bracket(report, order, case, trial):
    """Check real first-worker observations, including interrupted peer prefixes."""
    real = case.startswith("timer-replay-") and report.timer["timing"][trial]["clock"] == "real"
    settings = case == "settings-01" and trial.startswith("takeover-")
    if not (real or settings) or "wait-committed" not in order.actions:
        return  # Order.finish rejects any unconsumed bracket.

    # A short capture reaches the wait mark but fails before capture-ack.
    # Select the hook from the full trusted schedule even for that prefix.
    _, _, delay, schedule = report.cells[case, trial]
    capture = "capture-ack" in schedule
    armed = report.mode == "instrumented"
    stamp = order.one("schedule-bracket", "captureReapedMs scheduled privateMs hitMs inspectMs "
                      "firstWaitingMs uncertaintyUs")
    killed = "kill-reap" in order.actions
    expected = ["dispatch"]
    if armed:
        expected.append("@capture-before-cleanup" if capture else "@wait-committed")
    if capture:
        # The paused inspect has both a pre-read and a post-read at WAITING.
        expected.extend(["checkpoint", "checkpoint", "schedule-bracket", "wait-committed"])
        if killed:
            expected.extend(["capture-ack", "release-capture", "@wait-committed", "capture-cleanup",
                             "cleanup-ack"])
    else:
        expected.extend(["checkpoint", "schedule-bracket", "capture-cleanup", "wait-committed"])
    invoke = order.capture_prefix(expected)
    lower = integer(stamp["captureReapedMs"], invoke)
    scheduled = integer(stamp["scheduled"], lower)
    wait, = order.data["wait-committed"]
    same(scheduled, wait["scheduled"], "schedule-time")
    integer(stamp["uncertaintyUs"], 2001, 4001 + delay//2)
    observed = [integer(stamp["privateMs"])]
    if armed:
        hit = integer(stamp["hitMs"])
        integer(order.clocks[0], invoke, hit)
        observed.append(hit)
    else:
        require(stamp["hitMs"] is None, "schedule-hit")
    if capture:
        require(stamp["inspectMs"] is None, "schedule-inspect")
    else:
        observed.append(integer(stamp["inspectMs"]))
    first = min(observed)
    same(stamp["firstWaitingMs"], first, "schedule-observation")
    require(scheduled <= first and (not killed or max(observed) < scheduled + delay),
            "schedule-bracket")


def takeover(order, leg, delay, *, armed=True, reset=False, interrupted=False):
    """Both actual real-time legs, distinct from the retimed judge exercises."""
    due = original_due(order, delay)
    (invoke, ack), = order.brackets
    if leg == "before":
        require(due - delay//2 + 5 <= invoke <= ack <= due - delay//4, "before-takeover")
        integer(order.one("pre-due-inspect", "waiting")["waiting"])
    else:
        require(invoke > due, "after-takeover")
    bounds = order.one("dispatch-bracket",
                       "uncertaintyUs receiptAfterInvokeUs launchAfterInvokeUs execAfterInvokeUs")
    error = integer(bounds["uncertaintyUs"], 2001, 4001 + delay//2)
    receipt = integer(bounds["receiptAfterInvokeUs"])
    launch = integer(bounds["launchAfterInvokeUs"], receipt)
    elapsed = integer(bounds["execAfterInvokeUs"], launch)
    # The dispatch note is made at exec. Only the successor's launch can
    # supply X, and the instrumented worker stays paused through the fire hit.
    fire_hit = ["@fire-committed"] if armed else []
    order.sequence("worker", "dispatch", "kill-reap", "takeover", *fire_hit,
                   "dispatch", "dispatch-bracket")
    # A reset must still be observed within the independent watchdog.
    wait = max(0, due-invoke)
    require(elapsed <= (wait + 10000)*1000 and (elapsed >= delay*1000) == reset
            and launch + error >= wait*1000, "dispatch-window")
    if armed:
        integer(order.clocks[-1], max(due, invoke), invoke + (elapsed + error)//1000)
    if leg == "before":
        # O >= D-L/2 and R <= D-L/4 on the same monotonic timeline.
        require(receipt <= delay*250 and launch - receipt >= delay*250, "dispatch-window")
        order.sequence("takeover", "pre-due-inspect", "dispatch-bracket")
    require(abs(elapsed - receipt - order.after_ack[-1]) <= 1, "dispatch-clock")
    if reset or interrupted:
        return due, None
    terminal = order.one("await-terminal", "fired started takeoverToExecMs releaseAfterEligibilityMs")
    integer(terminal["takeoverToExecMs"], elapsed//1000, elapsed//1000)
    eligible = integer(terminal["releaseAfterEligibilityMs"], 0, 10000)
    require(abs(eligible + wait - elapsed//1000) <= 1, "eligibility-clock")
    fire = integer(terminal["fired"], max(invoke, due))
    integer(terminal["started"], fire, invoke + (elapsed + error)//1000)
    order.sequence("dispatch-bracket", "await-terminal")
    return due, fire


def timer_evidence(order, case, trial, mode, delay):
    real = trial in ("before", "after")
    capture = "capture-ack" in order.actions
    offer = (case, trial, mode) == ("timer-replay-01", "before", "release")
    order.expect("wrong-epoch", dict(refused=3))
    order.expect("capture-cleanup", dict(scratchRemoved=True, transcriptUnlinked=True))
    order.sequence("worker", "capture-cleanup", "kill-reap", "takeover")
    if real:
        due, fire = takeover(order, trial, delay, armed=mode == "instrumented")
    else:
        due = original_due(order, delay)
        fire = due + int(trial == "due-plus-one")
        terminal = order.one("await-terminal", "fired started takeoverToExecMs releaseAfterEligibilityMs")
        same([terminal["fired"], terminal["started"]], [fire, fire], "controlled-fire")
        integer(terminal["releaseAfterEligibilityMs"], 0, 10000)
        integer(terminal["takeoverToExecMs"], terminal["releaseAfterEligibilityMs"])
    if mode == "release":
        if offer:
            order.expect("release-arm-ignored", dict(unread=True, replyBytes=0))
            order.sequence("kill-reap", "release-arm-ignored", "takeover")
        return []
    cuts = [("wait-committed", 2)]
    if capture:
        cuts.insert(0, ("capture-before-cleanup", 2))
        order.sequence("worker", "@capture-before-cleanup", "wait-committed", "capture-ack", "release-capture",
                       "@wait-committed", "capture-cleanup", "cleanup-ack", "kill-reap")
    else:
        order.sequence("worker", "@wait-committed", "capture-cleanup", "wait-committed", "kill-reap")
    if trial == "due-minus-one":
        cuts.append(("poll-empty", 3))
    cuts.append(("fire-committed", 3))
    order.sequence("takeover", "@fire-committed", "await-terminal")
    samples = order.data.pop("decisions")
    if real:
        order.sequence("@fire-committed", "dispatch-bracket", "decisions", "await-terminal")
        final, = samples
        fields(final, ("samples",))
        polls = final["samples"]
        require(type(polls) is list and polls and (len(polls) > 1) == (trial == "before"), "timer-polls")
        last = order.brackets[0][0]
        for poll in polls[:-1]:
            last = integer(poll[0], last, due-1)
            same(poll, [last, due, due, None], "defer-sample")
        same(polls[-1], [fire, due, None, 5], "fire-sample")
        require(order.clocks[-1] == fire, "fire-clock")
    else:
        defer = [[due-1, due, due, None]] if trial == "due-minus-one" else []
        early = ["@poll-empty", "decisions"] if defer else []
        order.sequence("worker", "dispatch", "kill-reap", "takeover", *early,
                       "@fire-committed", "dispatch", "decisions", "await-terminal")
        expected = [dict(samples=defer)] if defer else []
        expected.append(dict(samples=defer + [[fire, due, None, 5]]))
        same(samples, expected, "controlled-samples")
        same(order.clocks, [due-delay, *([due-1] if defer else []), fire], "controlled-clocks")
    return cuts


def mapper(order, trial, accepted):
    observed = order.one(trial, "exit elapsedMs")
    last = "inspect-ready" if accepted else "check-unchanged"
    order.sequence(last, trial)
    if trial != "timeout":
        same(observed["exit"], 0 if accepted else 2, "mapper-exit")
        integer(observed["elapsedMs"], 0, 4999)
        return
    order.sequence(last, "mapper-deadline", trial)
    d = order.one("mapper-deadline", "limitMs exit forkToExecUs signalUs firstSignal signalAcceptedUs "
                  "signalBoundUs exitUs refusalUs reapedBeforeRefusal engineReapConfirmed reapedByUs operatorExitUs")
    for key in d.keys() - {"exit", "reapedBeforeRefusal", "engineReapConfirmed"}:
        integer(d[key])
    code = integer(d["exit"], -64, -1)
    require(d["limitMs"] == 5000 and d["signalBoundUs"] == 5_500_000
            and d["firstSignal"] in (9, 15, -code) and d["reapedBeforeRefusal"] is True
            and d["engineReapConfirmed"] is True and d["reapedByUs"] == d["refusalUs"]
            and 5_000_000 <= d["signalUs"] <= min(d["signalAcceptedUs"], d["exitUs"]) <= 5_500_000
            and d["exitUs"] < 6_000_000 and d["exitUs"] <= d["refusalUs"] <= d["operatorExitUs"],
            "mapper-deadline")
    same(observed, dict(exit=code, elapsedMs=d["exitUs"]//1000), "mapper-timeout")


def watchdog(order, peer):
    death = ["kill-reap"] if "kill-reap" in order.actions else []
    order.sequence("worker", "dispatch", "helper-ack", *death, "guard-deadline", "watchdog", "confirm-exit")
    d = order.one("guard-deadline", "releaseBracketUs clockSource releaseSendUs releaseUpperUs guardUs "
                  "releaseBeginUs releaseAcceptedUs releaseReceivedUs exerciseUs signalBoundUs cleanupBoundUs "
                  "reapedByUs createUs forkUs execUs reporterExitUs reporterFromGuardUs members")
    for key in d.keys() - {"clockSource", "members"}:
        integer(d[key], -60_000_000 if key in ("guardUs", "releaseBeginUs") else 0)
    require(d["clockSource"] == ("send" if peer else "grant") and d["exerciseUs"] == 60_000_000
            and d["signalBoundUs"] == 60_500_000 and d["cleanupBoundUs"] == 65_000_000
            and d["guardUs"] <= 0 and d["guardUs"] <= d["releaseBeginUs"] <= d["releaseSendUs"]
            <= d["releaseUpperUs"] == min(d["releaseAcceptedUs"], d["releaseReceivedUs"])
            and d["releaseReceivedUs"] <= d["createUs"] <= d["forkUs"] <= d["execUs"]
            and d["reapedByUs"] <= d["reporterExitUs"] <= d["cleanupBoundUs"]
            and type(d["members"]) is list and len(d["members"]) == 2, "guard-deadline")

    def from_guard(offset, reported):
        # The observer truncates each difference separately to microseconds.
        require(abs(reported - (offset - d["guardUs"])) <= 1, "guard-clock")

    from_guard(d["reporterExitUs"], d["reporterFromGuardUs"])
    require(order.after_ack[0] >= d["execUs"] - d["guardUs"], "guard-acquisition")
    for member in d["members"]:
        fields(member, ("firstSignal", "signalUs", "signalFromGuardUs", "signalAcceptedUs", "killUs",
                        "killFromGuardUs", "killAcceptedUs", "exit", "exitUs", "exitFromGuardUs"))
        for key in member:
            integer(member[key], -9 if key == "exit" else 0)
        require(member["firstSignal"] in (9, 15) and member["exit"] == -9
                and d["execUs"] <= member["signalUs"]
                and member["signalUs"] >= d["releaseUpperUs"] + 60_000_000
                and member["signalUs"] <= member["killUs"] <= member["exitUs"] <= d["reapedByUs"]
                and member["signalUs"] <= min(member["signalAcceptedUs"], member["exitUs"]) <= 60_500_000
                and member["killAcceptedUs"] >= member["killUs"], "guard-member")
        for event in ("signal", "kill", "exit"):
            from_guard(member[event+"Us"], member[event+"FromGuardUs"])
        if member["firstSignal"] == 9:
            for suffix in ("Us", "FromGuardUs", "AcceptedUs"):
                require(member["signal"+suffix] == member["kill"+suffix], "guard-kill")
    terminal = order.one("watchdog", "elapsedMs releaseBracketUs reapedByMs")
    elapsed = integer(terminal["elapsedMs"], 60000, 65000)
    # The first member is the leader. Exercise starts at the *upper*
    # endpoint, whereas exitUs and the reaping bound use the earlier one.
    duration = d["members"][0]["exitUs"] - d["releaseUpperUs"]
    require(0 <= duration - elapsed*1000 <= 1000, "guard-elapsed")
    integer(d["releaseBracketUs"], 1)
    require(d["releaseBracketUs"] - (d["releaseUpperUs"] - d["releaseSendUs"]) in (0, 1)
            and (d["clockSource"] != "send" or d["releaseSendUs"] == 0), "guard-bracket")
    same(terminal, dict(terminal, releaseBracketUs=d["releaseBracketUs"], reapedByMs=d["reapedByUs"]//1000+1),
         "guard-reap")


def wire(order, trial, spec, row):
    if trial in spec["directStdout"]:
        staged = order.one("wait-committed", "transport bytes writes pressure")
        direct = row["direct"]
        fields(direct, staged)
        require(direct["transport"] == ("file" if trial == "regular-file" else "pipe"), "wire-direct")
        for evidence in (direct, staged):
            integer(evidence["bytes"], 6, (1 << 20)+4)
            integer(evidence["writes"], 4)
            require(evidence["transport"] in ("pipe", "file") and type(evidence["pressure"]) is bool,
                    "wire-transport")
            if trial == "backpressure":
                require(evidence["bytes"] == spec["pressureBodyBytes"]+4 and
                        (evidence["transport"] == "file" or evidence["pressure"]), "wire-pressure")
        order.expect("fragment", *(dict(transport=staged["transport"], bytes=n) for n in (1, 4, 5)))
        order.sequence("worker", "fragment", "fragment", "fragment", "wait-committed")
        return
    if trial in spec["failures"]["trials"]:
        event = order.one("inspect-failed", "bytes exit")
        # Both failure bodies contain a fixed-width attempt ID and no path.
        size = 218 if trial == "failed" else 227
        same(event, dict(exit=spec["failures"]["exit"], bytes=size), "wire-failure")
    else:
        integer(order.one("whole-group-exit", "elapsedUs")["elapsedUs"], 1, 5_000_001)
        if trial in spec["mapperFaults"]["trials"]:
            order.sequence("whole-group-exit", "start")
            recipe = spec["mapperFaults"]["trials"][trial]
            event = order.one("start", "bytes exit mapperExit")
            same([event["exit"], event["mapperExit"]], [2, recipe["exit"]], "wire-mapper")
        else:
            order.sequence("worker", "whole-group-exit", "inspect-blocked")
            recipe = spec["malformed"]["trials"][trial]
            event = order.one("inspect-blocked", "bytes exit")
            same(event["exit"], recipe["exit"], "wire-exit")
        if "hex" in recipe:
            same(event["bytes"], len(bytes.fromhex(recipe["hex"])), "wire-length")
        if "prependBody" in recipe:
            order.sequence("whole-group-exit", "ordinary-component", "inspect-blocked")
            integer(event["bytes"], 489 if trial.endswith("-failed") else 272,
                    489 if trial.endswith("-failed") else 4096)
            order.expect("ordinary-component", dict(hostReplyBytes=0, externalRequests=0, effectRecords=0,
                         stdoutEnded=True, writes=1, acceptedBytes=event["bytes"], exit=0))
    integer(event["bytes"], 1)


def recovery(order, case, trial, *, peer=False):
    if case == "drain-01":
        for name in ("takeover-idle", "takeover-older", "drain-older"):
            order.expect(name, dict(refused=1, exit=4))
    if case == "guard-01":
        if trial in ("owner-stuck", "live-watchdog"):
            watchdog(order, peer)
        if trial in ("owner-finish", "owner-exit-unconfirmed"):
            order.expect("guard-evidence", dict(transcript=True, separateExitFacts=True))
            order.sequence("kill-reap", "remove-gate", "guard-evidence", "confirm-finish")
        if trial.endswith("-unconfirmed"):
            order.sequence("helper-ack", "@withhold-exit", "withhold-exit", "remove-gate")
            return [("withhold-exit", 2)]
    if case == "lost-start-01":
        if trial == "after-entry":
            integer(order.one("watch-no-retry", "elapsedMs")["elapsedMs"], 10000)
        elif trial == "before-release":
            order.sequence("worker", "@started", trial, "kill-reap")
            return [("started", 2)]
        else:
            cut = "mid-header" if trial == "mid-header" else "released"
            order.sequence("worker", "dispatch", trial, "kill-reap")
            order.sequence("worker", "@"+cut, trial, "kill-reap", "kill-group", "delivery", "confirm-exit")
            order.expect("delivery", dict(bytes=2 if trial == "mid-header" else 0,
                                          ownerReaped=True, groupReaped=True))
            return [(cut, 2)]
    if case == "pre-start-01":
        if trial == "claimed":
            order.sequence("worker", "@claimed", "after-claim", "kill-reap", "takeover", "@prepared",
                           "check-requeue", "dispatch", "@wait-committed", "wait-committed")
            order.checkpoint("after-claim", -1, (2,))
            order.checkpoint("@prepared", 1, (3,))
            return [("claimed", 2), ("prepared", 3), ("wait-committed", 3)]
        order.sequence("worker", "@prepared", "fail-prepare" if trial == "prepare" else "substitute-handler")
        order.checkpoint("@prepared", 1, (1,))
        order.checkpoint("inspect-ready", -1, (1,))
        order.expect("inspect-ready", dict(exit=6))
        return [("prepared", 2)]
    if case == "stale-owner-01" and trial.startswith("stale-"):
        order.sequence("remove-gate", "@reporter-ready", "pause-reporter", "@stale-rejected",
                       "submit-stale", "resume-reporter", "@wait-committed", "wait-committed")
        order.expect("submit-stale", dict(inject=trial, expectedHead=2 if trial == "stale-head" else 3,
                                          expectedEpoch=1 if trial == "stale-epoch" else 2))
        require(len(set(order.clocks)) == 1, "reporter-clock")
        return [("reporter-ready", 2), ("stale-rejected", 2), ("wait-committed", 2)]
    if trial in ("fire-first", "takeover-first", "before-fire", "after-fire"):
        start = order.clocks[0]
        after = trial in ("fire-first", "after-fire")
        cuts = [("wait-committed", 2)]
        clocks = [start]
        if trial == "fire-first":
            cuts.append(("takeover-observed", 2))
            clocks.append(start+2001)
        cuts.append(("fire-committed" if after else "fire-before-commit", 2))
        clocks.append(start+2000)
        mark = "after-fire" if after else ("pause-before-writer" if trial == "takeover-first" else "before-fire")
        pause = ["@takeover-observed", "pause-takeover"] if trial == "fire-first" else []
        order.sequence("worker", "@wait-committed", "wait-committed", *pause, "set-due", "@"+cuts[-1][0], mark)
        if not after:
            order.checkpoint(mark, 1, (4,))
        successor = "ack-takeover" if trial == "fire-first" else "takeover"
        verify = ["dispatch"] if len(order.dispatches) == 2 else []
        order.sequence("worker", "dispatch", "@wait-committed", mark, successor, *verify,
                       "check-fired-prefix" if after else "await-terminal")
        if trial == "takeover-first":
            cuts.append(("takeover-acquired", 3))
            clocks.append(start+2001)
            order.expect("check-wait", dict(head=4, epoch=3, entries=1))
            event = order.one("takeover-dispatch", "head execAfterInvokeUs")
            integer(event["head"], 7, 7)
            integer(event["execAfterInvokeUs"], 0, 1_999_999)
            order.sequence("dispatch", "ack-winner", "@takeover-acquired", "pause-winner", "check-wait",
                           "release-winner", "dispatch", "takeover-dispatch")
            require(order.after_ack[-1] <= event["execAfterInvokeUs"], "takeover-dispatch")
        if case == "stale-owner-01":
            order.expect("stale-exit", dict(exit=4))
        same(order.clocks, clocks, "fire-clock")
        return cuts
    return []


def observations(report, row, case, trial, order, exits, peer_race):
    if case.startswith("timer-replay-"):
        return timer_evidence(order, case, trial, report.mode, row["delayMs"])
    if exits:
        order.expect(trial, *(dict(exit=code) for code in exits))
        calls = row["probes"].get("canonical", [])
        order.expect("canonical", *(dict(bytes=c["inputBytes"], exit=c["exit"]) for c in calls))
        sequence = []
        for i in range(len(exits)):
            sequence.extend(["checkpoint", order.actions[1], "inspect", trial, "checkpoint", "check-unchanged"])
            if i < len(calls):
                sequence.append("canonical")
        order.sequence(*sequence)
    elif case == "codec-01":
        order.expect(trial, dict(exit=2 if trial == "document-129" else 0))
    elif case == "identity-01" and trial in report.probes[case]["links"]:
        order.sequence("worker", "@wait-committed", "wait-committed", "set-due", "check-copy",
                       "physical-delta", "replace-link", "export")
        order.expect("export", dict(exit=6))
        order.expect("output", {}, dict(exit=6))
        order.expect("physical-delta", dict(fields=10))
        return [("wait-committed", 2)]
    elif case == "cli-01":
        order.expect("ordinary-argv", dict(exit=7))
    elif case == "usage-01":
        order.expect("invoke", dict(exit=2))
    elif case == "mapper-01":
        mapper(order, trial, trial in report.probes[case]["accept"])
    elif case == "wire-01":
        wire(order, trial, report.probes[case], row)
    elif case == "admission-01":
        if trial.endswith("-commit"):
            cut = "admission-committed" if trial == "after-commit" else "admission-before-commit"
            order.sequence("@"+cut, "start-to-cut", "admission-root-unlocked", "kill-submitter")
            order.checkpoint("inspect-ready", -1, (1,))
            order.expect("admission-root-unlocked", {})
            return [(cut, 1)]
        label = "race-P-Q" if trial == "conflict-race" else "race-P-P"
        order.sequence(label, "checkpoint", "checkpoint", "checkpoint", "inspect-ready")
        same(order.heads, [1, 1, 1], "race-heads")
        race = order.one(label, "winner mapped")
        integer(race["winner"], 0, 1)
        integer(race["mapped"], 2, 2)
        if peer_race:
            return [("peer-mapped", None)]*2
    elif case == "root-01":
        members = 1 if report.complete["command"] == "controls" else ROOT_MEMBERS[report.engine]
        if trial.endswith("-publication"):
            if trial == "after-publication":
                order.sequence("@root-published", "start-to-cut", "publication-membership", "kill-submitter")
                order.expect("publication-membership", dict(members=members))
                return [("root-published", None)]
            order.sequence("@root-before-publication", "start-to-cut", "kill-submitter")
            return [("root-before-publication", None)]
        if trial == "first-use-race":
            other = report.contender["engine"]
            order.expect("first-waiter", dict(holder="driver", waiter=report.engine))
            order.expect("queued-both", dict(holder=report.engine, waiter=other))
            order.sequence("write-A", "first-waiter", "queued-both", *["checkpoint"]*4, "one-winner")
            same(order.heads, [1]*4, "race-heads")
            won = order.one("one-winner", "contender payload members")
            require(won["contender"] == other and
                    lock(won["payload"])["sha256"] == report.contender["artifactSha256"], "contender")
            if report.contender_payload is not None:
                same(won["payload"], report.contender_payload, "contender-payload")
            integer(won["members"], members, members)
        elif trial == "other-revision":
            for action in ("inspect", "start-Q"):
                order.expect(action, dict(exit=5))
        elif trial != "missing":
            order.expect("wrong-store", dict(operation="inspect"), dict(operation="start"))
    elif case == "settings-01" and trial.startswith("takeover-"):
        order.expect("capture-cleanup", dict(scratchRemoved=True, transcriptUnlinked=True))
        original_due(order, row["delayMs"])
        if report.mode == "instrumented":
            return [("wait-committed", 2)]
    elif "consent-refused" in order.actions:
        order.expect("consent-refused", *(dict(resolverCalls=0, usableStage=v) for v in (True, False)))
    elif "completed-copy" in order.actions:
        order.expect("physical-delta", dict(fields=10))
        order.expect("completed-copy", dict(head=8, healthy=True, exactDelta=True))
        order.sequence("physical-delta", "completed-copy")
    else:
        return recovery(order, case, trial, peer=report.complete["command"] == "controls")
    return []


def trace(report, row, key, stage, *, result="pass", renamed=None):
    """One full trial. Only a pass has a schedule; exercises still have exact actions."""
    case, trial = key
    doc, primary, payloads = stage
    _, variant, delay, schedule = report.cells[key]
    require((variant, delay) == (primary["stagedVariant"], primary["delayMs"]), "primary-partition")
    actions = schedule[1:]
    expected = dict(result=result, case=case, trial=trial, seed=1, actions=actions, **primary)
    if renamed:
        expected.update(case="valid-orderings", trial=renamed)
    if result == "pass":
        expected["schedule"] = ["trial:" + renamed, *actions] if renamed else schedule
    if case == "evidence-pair-01":
        expected.update(assertion=report.timer["verification"][trial]["assertion"],
                        verifierSha256=payloads["verifier"]["sha256"], order=actions)
        same(row, expected, "verifier-evidence")
        return
    extra = ["starts", "entries", "transactions", "order"]
    if doc is None:
        # Only setup exercises can lack a reproducible descriptor. Keep the
        # two format-checked identifiers out of all trusted expectations.
        require(result == "exercise" and (case == "wire-01" or key == ("mapper-01", "timeout")),
                "unidentified-stage")
        require(matches(row["descriptorSha256"], "[0-9a-f]{64}") and
                matches(row["revision"], "wrv1_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]"), "setup-digest")
        extra.extend(("descriptorSha256", "revision"))
    if "direct-handler" in actions:
        extra.append("direct")
        actions = actions[1:]
    if "unreleased-copy" in actions:
        extra.append("unreleased")
        split = actions.index("completed-copy")+1
        second = Order(row["unreleased"], actions[split:])
        second.expect("physical-delta", dict(fields=8))
        second.expect("unreleased-copy", dict(head=3, healthy=True, exactDelta=True))
        second.sequence("checkpoint", "checkpoint", "worker", "@started", "kill-reap",
                        "checkpoint", "checkpoint", "physical-delta", "checkpoint", "unreleased-copy")
        same([second.heads, second.entries], [[0, 1, 3, 3, 3], [0, 0, 1, 1, 1]], "unreleased-start")
        require(not second.dispatches, "unreleased-start")
        second.finish([("started", 2)])
        actions = actions[:split]
    if case == "descriptor-01" and trial in ("stale-pin", "changed-handler"):
        report.substitution(row["probes"]["declarations"][0]["handler"])
    expected["probes"], exits = probe_records(report, doc, case, trial)
    fields(row, (*expected, *extra))
    same({k: row[k] for k in expected}, expected, "trial-binding")
    order = Order(row["order"], actions)
    history(row, order, case, trial)
    schedule_bracket(report, order, case, trial)
    order.finish(observations(report, row, case, trial, order, exits, renamed is not None))


@checked
def engine(raw, info, batch, engine, build_kind, subjects, *, pins=None, contender_payload=None):
    """Return filename -> flat result-v1 rows for exactly one engine build."""
    fields(subjects, batch.subjects)
    report = Report(raw, info, batch, subjects, pins, "engine", engine, build_kind, contender_payload)
    stages = {}
    for name, record in subjects.items():
        variant, delay = name.removesuffix(".json").rsplit("-", 1)
        stage = report.identify(record, engine, variant, int(delay))
        _, primary, payloads = stage
        build = report.builds[name]
        require(primary["engineSha256"] == build["artifactSha256"]
                and primary["revision"] == build["revisionId"], "primary-build")
        base = subjects[BASE]
        same(payloads, dict(base["payloads"], handler=report.variants[variant]), "partition-payloads")
        same(record["sourceLocks"], dict(base["sourceLocks"], source=record["sourceLocks"]["source"]),
             "partition-sources")
        stages[name] = stage
    results = {name: [] for name in stages}
    for group in (BASE, LONG):
        if group not in subjects:
            continue
        same(next(report.rows), subjects[group], "engine-identify")
        pending = {key for key, cell in report.cells.items() if (cell[0] == LONG) == (group == LONG)}
        while pending:
            row = next(report.rows)
            key = row.get("case"), row.get("trial")
            require(key in pending, "unexpected-engine-trial")
            pending.remove(key)
            name, _, _, schedule = report.cells[key]
            trace(report, row, key, stages[name])
            results[name].append(dict(kind="wharfie.qualification.result", schemaVersion=1,
                                      **report.shared[name], **report.builds[name],
                                      profile=PROFILE, caseId=key[0], seed=1, schedule=schedule,
                                      status="passed", mutantId=None, failedAssertion=None))
    report.finish(len(report.cells))
    return results


def verifier_calls(report, replay, change, elapsed):
    """One replaced verifier, on the stores and transcript the valid one accepted.

    The judge logs only these calls, still on the lost trial's clock.
    """
    fields(replay, ("case", "trial", "seed", "actions", "order"))
    verification = report.timer["verification"]
    proofs = verification["actions"][:3]
    wrong, = (i for i, proof in enumerate(proofs) if verification[proof]["mutant"] == change)
    actions = proofs[:wrong]
    same([replay[k] for k in ("case", "trial", "seed", "actions")], [*LOST, 1, actions], "control-replay")
    order = Order(replay["order"], actions, epoch=4, elapsed=elapsed)
    # Stable reads surround every call, including the one whose verdict
    # fails. Only an accepted verdict adds a mark.
    calls = []
    for proof in actions:
        order.expect(proof, dict(assertion=verification[proof]["assertion"]))
        calls.extend(["checkpoint", "checkpoint", proof])
    same(order.names, [*calls, "checkpoint", "checkpoint"], "verifier-calls")
    reads = 2*wrong + 2
    same([order.heads, order.entries], [[4]*reads, [1]*reads], "verifier-store")
    order.finish([])
    return order.elapsed


def interrupted(report, replay, change, trial):
    """The caught row records the innermost interrupted trial, not a full pass."""
    fields(replay, ("case", "trial", "seed", "actions", "order"))
    case = {"disposition-drift": "wire-01", "mixed-admission": "admission-01"}.get(change, "timer-replay-01")
    last = {"mixed-admission": "race-P-Q", "forged-replay": "start-discard",
            "short-capture": "wait-committed", "same-wrong-answer": "await-terminal",
            "session-drift": "inspect-wait", "reset-dispatch": "takeover",
            "reset-timer": "takeover", "duplicate-entry": "takeover",
            "admission-drift": "takeover"}.get(change, "worker")
    full = report.cells[case, trial][3][1:]
    actions = full[:full.index(last)+1]
    same([replay[k] for k in ("case", "trial", "seed", "actions")],
         [case, trial, 1, actions], "control-replay")
    order = Order(replay["order"], actions)
    schedule_bracket(report, order, case, trial)
    if change in ("mixed-admission", "forged-replay", "swapped-history"):
        launches = []
    elif change in ("duplicate-entry", "admission-drift", "reset-dispatch", "same-wrong-answer"):
        launches = [3, 7]
    else:
        launches = [3]
    same(order.dispatches, launches, "interrupted-dispatch")
    cuts = []
    if change == "mixed-admission":
        cuts = [("peer-mapped", None)]*2
        same(order.names, ["fresh", "@peer-mapped", "@peer-mapped", "race-P-Q"], "mixed-admission")
        order.expect("race-P-Q", dict(winner=0, mapped=2))
    elif change == "same-wrong-answer":
        cuts = timer_evidence(order, case, trial, report.mode, 2000)
        order.checkpoint("await-terminal", -1, (8,))
        require(order.entries[-1] == 2 and order.names[-1] == "await-terminal", "interrupted-output")
    elif change in ("swapped-history", "wrong-cut"):
        # STARTED must validate before dispatch; a malformed hit is never logged.
        order.capture_prefix(["dispatch"] if change == "wrong-cut" else [])
    elif change in ("leaked-fence", "projection-drift", "short-capture"):
        cuts = [("capture-before-cleanup", 2)]
        if change == "short-capture":
            original_due(order, 2000)
        else:
            # Only the public disclosure reaches inspect's private pre-check.
            checks = ["checkpoint"] if change == "leaked-fence" else []
            order.capture_prefix(["dispatch", "@capture-before-cleanup", *checks])
    elif "kill-reap" in actions:
        cuts = [("wait-committed", 2)]
        if trial == "before":
            cuts.insert(0, ("capture-before-cleanup", 2))
        order.expect("capture-cleanup", dict(scratchRemoved=True, transcriptUnlinked=True))
        if "wrong-epoch" in actions:
            order.expect("wrong-epoch", dict(refused=3))
        if change in ("session-drift", "reset-timer"):
            original_due(order, 2000)
        else:
            cuts.append(("fire-committed", 3))
            reset = change == "reset-dispatch"
            due, _ = takeover(order, trial, 2000, reset=reset, interrupted=True)
            if not reset:
                order.sequence("dispatch-bracket", "decisions")
                samples = order.one("decisions", "samples")["samples"]
                require(type(samples) is list and len(samples) >= 2, "peer-samples")
                last = order.brackets[0][0]
                for sample in samples[:-1]:
                    last = integer(sample[0], last, due-1)
                    same(sample, [last, due, due, None], "peer-defer")
                same(samples[-1], [order.clocks[-1], due, None, 5], "peer-fire")
    order.finish(cuts)


class Judge:
    """Keep setup and verdicts associated with their specific staged peer."""

    def __init__(self, report, subjects, controls):
        self.report = report
        self.subjects = iter(subjects)
        self.selected = []
        self.required = {c["case"]: c for c in controls if c["variants"]}
        for name, assertion in (("wrong-cut", "cut-key"), ("short-capture", "short-frame")):
            self.required[name] = dict(assertion=assertion,
                                       variants=[dict(change=name, combined=False, trial="before")])

    def peer(self, label, *, combined=False):
        subject = next(self.subjects)
        variant = "protocol-failed" if label == "disposition-drift" else "ordinary"
        stage = self.report.identify(subject, label, variant, combined=combined)
        same(next(self.report.rows), subject, "peer-identify")
        self.current = subject
        self.combined = combined
        self.digest = stage[1]["descriptorSha256"]

    def exercise(self, key):
        row = next(self.report.rows)
        variant = self.report.cells[key][1]
        stage = self.report.stage(self.current, variant, combined=self.combined)
        trace(self.report, row, key, stage, result="exercise")
        return row

    def group(self, keys):
        pending = set(keys)
        base = self.report.stage(self.current)
        descriptors = {base[1]["descriptorSha256"]}
        revisions = {base[1]["revision"]}
        while pending:
            row = next(self.report.rows)
            key = row.get("case"), row.get("trial")
            require(key in pending, "unexpected-exercise")
            pending.remove(key)
            variant = self.report.cells[key][1]
            if variant == "ordinary":
                stage = base
            elif variant in self.report.variants:
                stage = self.report.stage(self.current, variant)
            else:
                # These exercises have no identify line or result-v1 output.
                # The batch pins the executable digest, but omits both sizes
                # needed to reproduce the peer descriptor and source lock.
                primary = dict(base[1], stagedVariant=variant, witnessSha256=self.report.handlers[variant])
                del primary["descriptorSha256"], primary["revision"]
                stage = None, primary, base[2]
            if variant != "ordinary":
                require(row["descriptorSha256"] not in descriptors and row["revision"] not in revisions,
                        "shared-setup")
                descriptors.add(row["descriptorSha256"])
                revisions.add(row["revision"])
            trace(self.report, row, key, stage, result="exercise")

    def select(self):
        row = next(self.report.rows)
        self.selected.append(row)
        return row

    def positive(self):
        self.peer("role-peer")
        role = self.current
        for name in ("admission-p", "admission-q"):
            trace(self.report, self.select(), ("admission-01", "conflict-race"),
                  self.report.stage(role), renamed=name)
        # Role exercises include the two publication cuts, but none of
        # root_checks, identity_checks or corruption_checks.
        cases = self.report.matrix["cases"]
        roles = ("wire-01", "descriptor-01", "codec-01", "cli-01", "usage-01",
                 "mapper-01", "admission-01", "settings-01", "consent-01")
        keys = [(case, trial) for case in roles for trial in cases[case]["both"]]
        for case in ("admission-01", "root-01"):
            keys.extend((case, trial) for trial in cases[case]["instrumented"])
        self.group(keys)
        for combined, name in ((False, "separate"), (True, "combined")):
            self.peer(name+"-peer", combined=combined)
            if not combined:
                same(self.current, dict(role, subject="separate-peer"), "separate-peer")
            for leg in ("before", "after"):
                setup = self.exercise(("timer-replay-01", leg))
                trial = leg + "-" + name
                same(self.select(), dict(setup, result="pass", case="valid-orderings", trial=trial,
                                         schedule=["trial:"+trial, *setup["actions"]]), "ordering-peer")
                if not combined:
                    row = self.select()
                    fields(row, (*PASS, "descriptorSha256", "offsets", "samples"))
                    require(row["trial"] == "dispatch-"+leg and row["descriptorSha256"] == self.digest,
                            "dispatch-peer")
                    reset = self.select()
                    fields(reset, ("result", "timing", "assertion", "offsets", "samples"))
                    require(reset["result"] == "exercise" and reset["timing"] == row["trial"], "reset-leg")
            if not combined:
                lost = self.exercise(LOST)
                self.verifiers(lost["order"][-1]["ms"])
                for trial in cases["evidence-pair-01"]["instrumented"]:
                    self.exercise(("evidence-pair-01", trial))
                same(self.select(), dict(result="pass", case="valid-orderings", trial="verifier", seed=1,
                                         schedule=["trial:verifier"], descriptorSha256=self.digest,
                                         order=self.report.timer["verification"]["actions"]), "verifier-peer")
            for trial in cases["timer-replay-01"]["instrumented"]:
                self.exercise(("timer-replay-01", trial))
            if combined:
                self.exercise(("stale-owner-01", "fire-first"))
                self.exercise(("timer-consumed-01", "after-fire"))
        return role

    def catch(self, name, variant):
        """The driver restores the one named fault before it emits this row."""
        cell = self.required[name]
        row = self.select()
        same(row, dict(result="caught", control=name, assertion=cell["assertion"], change=variant["change"],
                       timing=variant["trial"], combined=variant["combined"], matrix="case" in cell,
                       isolated=True, replay=row["replay"]), "caught-peer")
        return row["replay"]

    def summary(self, name, digests):
        cell = self.required.pop(name)
        if "case" not in cell:
            return
        assertion = cell["assertion"]
        variants = [dict(v, descriptorSha256=d) for v, d in zip(cell["variants"], digests)]
        same(self.select(), dict(result="pass", case=name, seed=1, trial=assertion, assertion=assertion,
                                 variants=variants, schedule=["trial:"+assertion]), "peer-summary")

    def verifiers(self, elapsed):
        """Three substitutions within the separate peer's own paired run."""
        valid = self.current
        images = {valid["payloads"]["verifier"]["sha256"]}
        for name in VERIFIERS:
            variant, = self.required[name]["variants"]
            subject = next(self.subjects)
            image = lock(subject["payloads"]["verifier"])
            require(image["sha256"] not in images, "shared-verifier")
            images.add(image["sha256"])
            same(subject, dict(valid, subject=variant["change"],
                               payloads=dict(valid["payloads"], verifier=image)), "verifier-stage")
            same(next(self.report.rows), subject, "peer-identify")
            elapsed = verifier_calls(self.report, self.catch(name, variant), variant["change"], elapsed)
            self.summary(name, [self.digest])

    def mutants(self):
        # The peer run order differs from trials.json. Keep repeated labels
        # (two restart delays, two wrong answers) in their original positions.
        for name in ("duplicate-entry", "reset-timer", "reset-dispatch", "session-drift",
                     "forged-replay", "same-wrong-answer", "leaked-fence", "swapped-history",
                     "projection-drift", "mixed-admission", "wrong-cut", "short-capture"):
            digests = []
            for v in self.required[name]["variants"]:
                self.peer(v["change"], combined=v["combined"])
                interrupted(self.report, self.catch(name, v), v["change"], v["trial"])
                digests.append(self.digest)
            self.summary(name, digests)
        require(not self.required and next(self.subjects, None) is None, "peer-coverage")


@checked
def controls(raw, info, batch, subjects, *, pins=None):
    """Return only the 22 passes, 19 catches and two timed exercises for Batch.check."""
    require(type(subjects) is list and len(subjects) == 22, "peer-count")
    report = Report(raw, info, batch, subjects, pins, "controls")
    judge = Judge(report, subjects, batch.controls)
    role = judge.positive()
    judge.mutants()
    # recovery_checks uses a fresh unannounced copy of the original peer.
    judge.current = role
    recovery_cases = ("drain-01", "stale-owner-01", "pre-start-01", "lost-start-01",
                      "timer-consumed-01", "guard-01")
    judge.group(key for key in report.cells if key[0] in recovery_cases and key[1] != "after-entry")
    report.finish(len(batch.controls))
    check_controls(batch.controls, judge.selected)
    return judge.selected
