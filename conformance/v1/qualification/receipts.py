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
        self.records, self.actions = records, actions
        self.data = defaultdict(list)
        self.tokens, self.cuts, self.clocks = [], [], []
        self.dispatches, self.after_ack, self.brackets = [], [], []
        self.reads = []
        head = 0
        for event in records:
            require(type(event) is dict and type(event["action"]) is str, "trial-observation")
            elapsed = integer(event["ms"], elapsed)
            name = event["action"]
            facts = {k: v for k, v in event.items() if k not in ("action", "ms")}
            # Keep one token per record, including physical dispatches and
            # checkpoints. A hit and an action can share the same spelling.
            if "occurrence" in facts:
                self.tokens.append("@" + name)
                fields(facts, ("occurrence", "epoch", "clock"))
                integer(facts["occurrence"], 1, 1)
                if facts["epoch"] is not None:
                    integer(facts["epoch"], epoch, epoch)
                self.clocks.append(integer(facts["clock"]))
                self.cuts.append((name, facts["epoch"]))
            elif name == "checkpoint":
                fields(facts, ("head", "epoch", "entries"))
                head = integer(facts["head"], head, 10)
                self.tokens.append(str(head))
                self.reads.append((head, integer(facts["entries"], 0, 2)))
                if head:
                    integer(facts["epoch"], epoch, epoch)
                else:
                    same(facts, dict(head=0, epoch=None, entries=0), "empty-checkpoint")
            elif name == "dispatch":
                self.tokens.append(name)
                fields(facts, ("head", "epoch", "afterAckUs"))
                require(epoch >= 2, "dispatch-before-worker")
                integer(facts["epoch"], epoch, epoch)
                self.after_ack.append(integer(facts["afterAckUs"]))
                self.dispatches.append(integer(facts["head"], 3, 9))
            else:
                self.tokens.append(name)
                if name in ("worker", "takeover", "ack-takeover"):
                    require(name in actions, "extra-worker")
                    epoch += 1
                    fields(facts, ("epoch", "bracket"))
                    integer(facts["epoch"], epoch, epoch)
                    start, ack = facts["bracket"]
                    integer(ack, integer(start))
                    self.brackets.append((start, ack))
                elif name in ("drain", "kill-reap"):
                    require(name in actions, "extra-stop")
                    same(facts, dict(epoch=epoch), "worker-epoch")
                else:
                    self.data[name].append(facts)
        self.elapsed = elapsed
        same([token for token in self.tokens if token in actions], actions, "action-order")

    def one(self, name, keys):
        record, = self.data.pop(name)
        fields(record, keys.split())
        return record

    def expect(self, name, *values):
        same(self.data.pop(name, []), list(values), "observation-evidence")

    def follow(self, script):
        """Match the whole log against one script (see below)."""
        require(matches(" ".join(self.tokens), script), "observation-order")

    def synced(self, first=3, second=7):
        """Checkpoints count logical STARTED events, at these two heads.

        A killed launch can leave such an event without a corresponding
        physical entry in the journal.
        """
        for head, count in self.reads:
            require(count == int(head >= first) + int(head >= second), "checkpoint-entries")

    def watched(self):
        """Time from the preceding mark through a watch for a retried activity."""
        end = self.tokens.index("watch-no-retry")
        start = max(i for i in range(end) if not self.tokens[i].isdigit())
        return integer(self.records[end]["ms"] - self.records[start]["ms"], 10000)

    def finish(self, cuts):
        same(self.cuts, cuts, "cut-evidence")
        require(all(k in self.actions and not any(values) for k, values in self.data.items()),
                "extra-observation")


# A script is the complete log of one trial. A number is a private checkpoint
# at that head, "@" marks a cut hit and every other word is a mark or a note.
# The driver reads the store on both sides of each operator call, so a missing
# or displaced read is a missing check. Only these parts can vary:
#  - the number of read pairs in a watch or while a drain starts;
#  - a launch that no cut holds back, seen among concurrent observations.
READY = "fresh 0 write-A 1 start "
WAIT = "worker dispatch 4 wait-committed replace-B "
DONE = "dispatch 8 inspect-completed "
DELETE = DONE + "8 8 drain delete "
IDLE = "8 output 8 8 drain 8 8 inspect-idle "
ENTER = "worker dispatch 3 3 3 "
RECOVER = "3 3 inspect-abandoned takeover 4 inspect-blocked "
WATCH = "(?:4 4 )+watch-no-retry 4 4 drain 4 4 inspect-blocked 4 output"


def first_wait(armed, *, capture=False, real=True):
    """The first timer worker, through its death."""
    if capture:
        hook = ("@capture-before-cleanup 4 4 schedule-bracket wait-committed capture-ack release-capture "
                "@wait-committed capture-cleanup cleanup-ack ")
    else:
        hook = "@wait-committed 4 " if armed else "4 "
        hook += "schedule-bracket " if real else ""
        hook += "capture-cleanup wait-committed "
    return "worker dispatch " + hook + "kill-reap "


def timer_script(trial, armed, *, capture, offer):
    real = trial in ("before", "after")
    fire = "@fire-committed dispatch " if armed else "dispatch "
    if trial == "due-minus-one":
        fire = "@poll-empty decisions 4 4 4 " + fire
    elif trial == "before":
        # Without a cut, the launch can precede the end of the last poll.
        fire = "pre-due-inspect " + fire if armed else "(?:pre-due-inspect dispatch|dispatch pre-due-inspect) "
    fire += "dispatch-bracket " if real else ""
    fire += "decisions " if armed else ""
    return ("fresh 0 0 inspect-missing 0 invalid-mapper write-A 1 start-discard 1 start-replay 1 conflict "
            + first_wait(armed, capture=capture, real=real) + ("release-arm-ignored " if offer else "")
            + "4 replace-B 4 inspect-wait 4 wrong-epoch 4 reinspect-wait 4 owner-active 4 reinspect-owner "
            + ("4 4 " if trial == "after" else "") + "takeover " + fire + "8 await-terminal " + IDLE
            + "delete 8 start-replay 8 8 inspect-final 8 output 8 conflict")


def fire_script(trial, paused):
    """Interrupt one controlled fire. `paused` is the head at a committed cut."""
    waiting = READY + "worker dispatch @wait-committed 4 4 4 wait-committed replace-B "
    if trial == "before-fire":
        return (waiting + "set-due @fire-before-commit before-fire 4 kill-reap 4 4 inspect-wait "
                "takeover dispatch 8 await-terminal 8 output 8 8 drain")
    if trial == "takeover-first":
        return (waiting + "set-due @fire-before-commit pause-before-writer 4 takeover ack-winner "
                "@takeover-acquired pause-winner 4 4 resume-loser stale-exit 4 4 check-wait release-winner "
                "dispatch takeover-dispatch 8 await-terminal 8 output 8 8 drain")
    # A co-committed STARTED is abandoned without launching a second handler.
    launched = paused != 7
    if trial == "after-fire":
        body = (f"set-due @fire-committed after-fire {paused} kill-reap {paused} {paused} inspect-fired "
                "takeover " + ("dispatch " if launched else ""))
    else:
        body = (f"@takeover-observed pause-takeover set-due @fire-committed after-fire {paused} ack-winner "
                "resume-takeover ack-takeover ")
        # The successor runs while the old owner resumes and exits.
        body += ("(?:dispatch resume-old stale-exit|resume-old dispatch stale-exit|"
                 "resume-old stale-exit dispatch) " if launched else "resume-old stale-exit ")
    head = 10 if paused == 6 else 8
    return waiting + body + f"{head} check-fired-prefix {head} output {head} {head} drain"


def recovery_script(trial):
    held = READY + "hold-entry " + ENTER + "await-entry "
    helper = READY + "hold-entry spawn-helper " + ENTER + "helper-ack "
    if trial in ("stale-attempt", "stale-generation", "stale-fence", "stale-head", "stale-epoch", "stale-session"):
        return (held + "remove-gate @reporter-ready 3 pause-reporter @stale-rejected submit-stale 3 3 "
                "inspect-started resume-reporter @wait-committed 4 4 4 wait-committed 4 4 drain")
    return {
        "interrupted": READY + "1 1 takeover-idle 1 inspect-ready hold-entry " + ENTER + "await-entry "
                       "3 3 takeover-older 3 inspect-held 3 3 drain-older 3 inspect-held request-drain "
                       "(?:3 3 )+3 inspect-draining kill-drainer kill-reap kill-group confirm-exit "
                       "3 3 inspect-draining wrong-epoch 3 3 inspect-draining owner-active 3 3 inspect-draining "
                       "takeover 4 inspect-blocked remove-gate " + WATCH,
        "delayed-reporter": held + "takeover ack-winner 4 inspect-blocked remove-gate confirm-finish stale-exit "
                            + WATCH,
        "prepare": READY + "1 worker @prepared 1 1 fail-prepare io-exit 1 1 inspect-ready",
        "substitution": READY + "1 worker @prepared 1 1 substitute-handler integrity-exit restore-handler "
                                "1 1 inspect-ready",
        "claimed": READY + "worker @claimed 2 after-claim kill-reap 2 2 inspect-claimed takeover @prepared "
                           "3 3 3 check-requeue dispatch @wait-committed 6 6 6 wait-committed 6 6 drain",
        "after-entry": held + "kill-reap kill-group confirm-exit " + RECOVER
                       + "remove-gate 4 4 drain worker 4 start-replay " + WATCH,
        "before-release": READY + "worker @started before-release kill-reap confirm-exit " + RECOVER + WATCH,
        # The hit and the handler's exec reach the observer independently.
        "before-delivery": READY + "worker (?:dispatch @released|@released dispatch) before-delivery "
                                   "kill-reap kill-group delivery confirm-exit " + RECOVER + WATCH,
        "mid-header": READY + "worker (?:dispatch @mid-header|@mid-header dispatch) mid-header "
                              "kill-reap kill-group delivery confirm-exit " + RECOVER + WATCH,
        "owner-finish": held + "kill-reap remove-gate guard-evidence confirm-finish " + RECOVER + WATCH,
        "owner-stuck": helper + "kill-reap guard-deadline watchdog confirm-exit " + RECOVER + "remove-gate " + WATCH,
        "live-watchdog": helper + "3 guard-deadline watchdog confirm-exit 4 inspect-blocked remove-gate " + WATCH,
        "owner-exit-unconfirmed": helper + "@withhold-exit withhold-exit kill-reap remove-gate guard-evidence "
                                           "confirm-finish " + RECOVER + WATCH,
        # A live owner can still hold its guard's seal unread, so the judge
        # reads the private files only after the abandonment.
        "live-exit-unconfirmed": helper + "3 @withhold-exit withhold-exit remove-gate confirm-finish "
                                          "4 inspect-blocked guard-evidence " + WATCH,
    }[trial]


def admission_script(trial, peer_race):
    if trial in ("same-race", "conflict-race"):
        race = "race-P-Q" if trial == "conflict-race" else "race-P-P"
        return "fresh " + ("@peer-mapped @peer-mapped " if peer_race else "") + race + " 1 1 1 inspect-ready"
    # Submitter deaths. The publication cuts use the same routine.
    later = "inspect-missing 1 start 1 1 inspect-ready"
    return "fresh " + {
        "before-commit": "@admission-before-commit start-to-cut admission-root-unlocked kill-submitter "
                         "inspect-missing 1 start-Q 1 replay-Q 1 conflict-P 1 1 inspect-ready",
        "after-commit": "@admission-committed start-to-cut admission-root-unlocked kill-submitter "
                        "1 1 1 inspect-ready 1 start-replay 1 conflict 1 1 inspect-ready",
        "before-publication": "@root-before-publication start-to-cut kill-submitter " + later,
        "after-publication": "@root-published start-to-cut publication-membership kill-submitter " + later,
    }[trial]


def consent_script(trial, actions):
    """Disclosure refusals and private mutations, over an empty or a completed store."""
    completed = "worker" in actions
    start = READY + WAIT + DELETE if completed else "fresh "
    if "completed-copy" in actions:
        return start + "8 physical-delta 8 completed-copy"
    if trial == "redaction":
        return start + "8 8 8 conflict 8 redaction"
    head = 8 if completed else 0
    return start + f"{head} {head} consent-refused " * actions.count("consent-refused") + f"{head} {trial}"


def wire_script(trial, spec):
    if trial in spec["mapperFaults"]["trials"]:
        return "fresh 0 whole-group-exit start 0 check-unchanged"
    start = READY + "worker dispatch "
    if trial in spec["directStdout"]:
        # Each partial write holds the handler at STARTED for a check and the
        # reads around inspect. Only the last write can settle it.
        return (start + "3 3 3 fragment "*3 + "4 schedule-bracket wait-committed replace-B " + DONE + IDLE).rstrip()
    if trial in spec["failures"]["trials"]:
        outcome = "4 inspect-failed "
    else:
        effect = "prependBody" in spec["malformed"]["trials"][trial]
        outcome = "whole-group-exit 4 " + ("ordinary-component " if effect else "") + "inspect-blocked "
    return start + outcome + "4 output 4 4 drain 4 4 inspect-idle"


def script(report, case, trial, actions, *, paused=None, peer_race=False):
    """Select the log for a trusted schedule. Never read it from the report."""
    armed = report.mode == "instrumented"
    if case.startswith("timer-replay-"):
        offer = (case, trial, armed) == ("timer-replay-01", "before", False)
        return timer_script(trial, armed, capture="capture-ack" in actions, offer=offer)
    if case == "settings-01":
        if trial.startswith("takeover-"):
            return READY + first_wait(armed) + "4 replace-B 4 4 settings-refused 4 4 takeover " + DELETE + "8 output"
        return READY + "1 1 settings-refused 1 1 " + WAIT + DELETE + "8 output"
    if trial in ("before-fire", "after-fire", "takeover-first", "fire-first"):
        return fire_script(trial, paused)
    if case in ("drain-01", "stale-owner-01", "pre-start-01", "lost-start-01", "guard-01"):
        return recovery_script(trial)
    if case == "admission-01" or trial.endswith("-publication"):
        return admission_script(trial, peer_race)
    if case in ("consent-01", "observation-01"):
        return consent_script(trial, actions)
    if case == "wire-01":
        return wire_script(trial, report.probes[case])
    if case == "mapper-01":
        if trial in report.probes[case]["accept"]:
            return "fresh 0 invoke 1 1 1 inspect-ready " + trial
        return "fresh 0 invoke 0 check-unchanged " + ("mapper-deadline " if trial == "timeout" else "") + trial
    if case == "identity-01" and trial in report.probes[case]["links"]:
        return (READY + "worker dispatch @wait-committed 4 4 wait-committed replace-B set-due " + DONE + IDLE
                + "8 check-source copy-store check-copy physical-delta replace-link export output "
                "check-unchanged check-source")
    if "inspect" in actions and case in ("descriptor-01", "codec-01"):
        # The store stays empty on both sides of each substituted stage.
        words = {actions[1]: "0 " + actions[1], "inspect": "inspect " + trial, "check-unchanged": "0 check-unchanged"}
        return " ".join(words.get(action, action) for action in actions)
    return {
        "passthrough": "fresh 0 ordinary-argv",
        "missing": "fresh 0 not-found",
        "first-use-race": "fresh write-A first-waiter queued-both 1 1 1 1 one-winner",
        "other-revision": READY + "1 pin-delay 1 inspect 1 start-Q check-unchanged",
        "other-app": READY + "wrong-store wrong-store",
        "ambiguous": READY + "wrong-store wrong-store",
    }.get(trial, "fresh 0 invoke 0 check-unchanged" if case == "usage-01" else " ".join(actions))


def history(row, order, case, trial):
    """Check transactions, launches and synced entries, including interrupted delivery.

    Return the head at a committed fire cut, the only one the engine selects.
    """
    actions = order.actions
    head, launches, shared, paused = 0, [], set(), None
    if "after-fire" in actions:
        paused = order.tokens[order.tokens.index("after-fire")+1]
        require(paused in ("5", "6", "7"), "cut-checkpoint")
        paused = int(paused)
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
    order.synced(5 if head == 6 else 3, 9 if head == 10 else 7)
    if "after-claim" not in actions:
        shared.add(3)  # First CLAIMED and STARTED may share a commit.
    previous = 0
    for i, current in enumerate(tx, 1):
        previous = integer(current, previous if i in shared else previous+1, previous+1)
    return paused


def original_due(order, delay):
    wait = order.one("wait-committed", "scheduled due")
    due = integer(wait["scheduled"]) + delay
    integer(wait["due"], due, due)
    return due


def schedule_bracket(report, order, case, trial):
    """Check a real completion sample, including those in interrupted peer prefixes."""
    if "schedule-bracket" not in order.data:
        return  # The script already requires or excludes one.
    # Select the hook from the full trusted schedule: a short capture fails
    # before capture-ack. The wire trials arm no cut in either build.
    _, _, delay, schedule = report.cells[case, trial]
    capture = "capture-ack" in schedule
    armed = report.mode == "instrumented" and case != "wire-01"
    stamp = order.one("schedule-bracket", "captureReapedMs scheduled privateMs hitMs inspectMs "
                      "firstWaitingMs uncertaintyUs")
    invoke, _ = order.brackets[0]
    lower = integer(stamp["captureReapedMs"], invoke)
    scheduled = integer(stamp["scheduled"], lower)
    if case != "wire-01":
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
    # Every path replaces A only after finding its clock still before D.
    replaced = "replace-B" in order.actions
    require(scheduled <= first and (not replaced or max(observed) < scheduled + delay),
            "schedule-bracket")


def takeover(order, leg, delay, *, armed=True, reset=False, interrupted=False):
    """Both actual real-time legs, distinct from the retimed judge exercises."""
    due = original_due(order, delay)
    invoke, ack = order.brackets[-1]
    if leg == "before":
        require(due - delay//2 + 5 <= invoke <= ack <= due - delay//4, "before-takeover")
        integer(order.one("pre-due-inspect", "waiting")["waiting"])
    else:
        require(invoke > due, "after-takeover")
    bounds = order.one("dispatch-bracket",
                       "uncertaintyUs receiptAfterInvokeUs launchAfterInvokeUs execAfterInvokeUs")
    # D is exact. Only the offset between the two clocks is uncertain.
    error = integer(bounds["uncertaintyUs"], 1, 2001 + delay//2)
    receipt = integer(bounds["receiptAfterInvokeUs"])
    launch = integer(bounds["launchAfterInvokeUs"], receipt)
    elapsed = integer(bounds["execAfterInvokeUs"], launch)
    # A reset must still be observed within the independent watchdog. The
    # launch can fall inside the uncertainty, but the exec never can. Both
    # bounds allow for the fraction dropped from the invocation time.
    wait = max(0, due-invoke)
    require(elapsed <= (wait + 10000)*1000 and (elapsed >= delay*1000) == reset
            and min(launch + error, elapsed) >= (wait - 1)*1000, "dispatch-window")
    # The fire and STARTED samples precede the commit behind this launch.
    latest = invoke + 1 + (launch + error)//1000
    if armed:
        integer(order.clocks[-1], invoke + delay if reset else max(due, invoke), latest)
    if leg == "before":
        # O >= D-L/2 and R <= D-L/4 on the same monotonic timeline.
        require(receipt <= delay*250 and launch - receipt >= delay*250, "dispatch-window")
    require(abs(elapsed - receipt - order.after_ack[-1]) <= 1, "dispatch-clock")
    if reset or interrupted:
        return due, None
    terminal = order.one("await-terminal", "fired started takeoverToExecMs releaseAfterEligibilityMs")
    integer(terminal["takeoverToExecMs"], elapsed//1000, elapsed//1000)
    eligible = integer(terminal["releaseAfterEligibilityMs"], 0, 10000)
    require(abs(eligible + wait - elapsed//1000) <= 1, "eligibility-clock")
    fire = integer(terminal["fired"], max(invoke, due))
    integer(terminal["started"], fire, latest)
    return due, fire


def real_samples(order, leg, due):
    """Every pass from acquisition through the one the fire hit reports."""
    samples = order.one("decisions", "samples")["samples"]
    require(type(samples) is list and samples and (len(samples) > 1) == (leg == "before"), "timer-polls")
    last = order.brackets[-1][0]
    for sample in samples[:-1]:
        last = integer(sample[0], last, due-1)
        same(sample, [last, due, due, None], "defer-sample")
    same(samples[-1], [order.clocks[-1], due, None, 5], "fire-sample")


def timer_evidence(order, case, trial, mode, delay):
    real = trial in ("before", "after")
    order.expect("wrong-epoch", dict(refused=3))
    order.expect("capture-cleanup", dict(scratchRemoved=True, transcriptUnlinked=True))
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
        if (case, trial) == ("timer-replay-01", "before"):
            order.expect("release-arm-ignored", dict(unread=True, replyBytes=0))
        return []
    cuts = [("wait-committed", 2)]
    if "capture-ack" in order.actions:
        cuts.insert(0, ("capture-before-cleanup", 2))
    if trial == "due-minus-one":
        cuts.append(("poll-empty", 3))
    cuts.append(("fire-committed", 3))
    if real:
        real_samples(order, trial, due)
        require(order.clocks[-1] == fire, "fire-clock")
    else:
        defer = [[due-1, due, due, None]] if trial == "due-minus-one" else []
        expected = [dict(samples=defer)] if defer else []
        expected.append(dict(samples=defer + [[fire, due, None, 5]]))
        order.expect("decisions", *expected)
        same(order.clocks, [due-delay, *([due-1] if defer else []), fire], "controlled-clocks")
    return cuts


def mapper(order, trial, accepted):
    observed = order.one(trial, "exit elapsedMs")
    if trial != "timeout":
        same(observed["exit"], 0 if accepted else 2, "mapper-exit")
        integer(observed["elapsedMs"], 0, 4999)
        return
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


def watchdog(order, trial, peer):
    d = order.one("guard-deadline", "releaseBracketUs clockSource releaseSendUs releaseUpperUs guardUs "
                  "releaseBeginUs releaseAcceptedUs releaseReceivedUs exerciseUs signalBoundUs cleanupBoundUs "
                  "reapedByUs createUs forkUs execUs reporterExitUs reporterFromGuardUs judgeHoldUs members")
    for key in d.keys() - {"clockSource", "members"}:
        integer(d[key], -60_000_000 if key in ("guardUs", "releaseBeginUs") else 0)
    require(d["clockSource"] == ("send" if peer else "grant") and d["exerciseUs"] == 60_000_000
            and d["signalBoundUs"] == 60_500_000 and d["cleanupBoundUs"] == 65_000_000
            and d["guardUs"] <= 0 and d["guardUs"] <= d["releaseBeginUs"] <= d["releaseSendUs"]
            <= d["releaseUpperUs"] == min(d["releaseAcceptedUs"], d["releaseReceivedUs"])
            and d["releaseReceivedUs"] <= d["createUs"] <= d["forkUs"] <= d["execUs"]
            and d["reapedByUs"] <= d["reporterExitUs"] <= d["cleanupBoundUs"] + d["judgeHoldUs"]
            and type(d["members"]) is list and len(d["members"]) == 2, "guard-deadline")

    # With a live owner the judge stops the guard at its exit syscall, for one
    # private read. Only that time is excused, and only after both deaths.
    require((d["judgeHoldUs"] > 0) == (trial == "live-watchdog"), "guard-hold")
    leaving = d["reapedByUs"] - d["judgeHoldUs"]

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
                and member["signalUs"] <= member["killUs"] <= member["exitUs"] <= leaving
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
    same(terminal["releaseBracketUs"], d["releaseBracketUs"], "guard-bracket")
    # The hold is truncated separately, so the difference can round down.
    integer(terminal["reapedByMs"], (leaving - int(d["judgeHoldUs"] > 0))//1000 + 1, leaving//1000 + 1)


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
        return
    if trial in spec["failures"]["trials"]:
        event = order.one("inspect-failed", "bytes exit")
        # Both failure bodies contain a fixed-width attempt ID and no path.
        size = 218 if trial == "failed" else 227
        same(event, dict(exit=spec["failures"]["exit"], bytes=size), "wire-failure")
    else:
        integer(order.one("whole-group-exit", "elapsedUs")["elapsedUs"], 1, 5_000_001)
        if trial in spec["mapperFaults"]["trials"]:
            recipe = spec["mapperFaults"]["trials"][trial]
            event = order.one("start", "bytes exit mapperExit")
            same([event["exit"], event["mapperExit"]], [2, recipe["exit"]], "wire-mapper")
        else:
            recipe = spec["malformed"]["trials"][trial]
            event = order.one("inspect-blocked", "bytes exit")
            same(event["exit"], recipe["exit"], "wire-exit")
        if "hex" in recipe:
            same(event["bytes"], len(bytes.fromhex(recipe["hex"])), "wire-length")
        if "prependBody" in recipe:
            integer(event["bytes"], 489 if trial.endswith("-failed") else 272,
                    489 if trial.endswith("-failed") else 4096)
            order.expect("ordinary-component", dict(hostReplyBytes=0, externalRequests=0, effectRecords=0,
                         stdoutEnded=True, writes=1, acceptedBytes=event["bytes"], exit=0))
    integer(event["bytes"], 1)


def recovery(order, case, trial, *, peer=False):
    watched = order.watched() if "watch-no-retry" in order.actions else None
    if case == "drain-01":
        for name in ("takeover-idle", "takeover-older", "drain-older"):
            order.expect(name, dict(refused=1, exit=4))
    if case == "guard-01":
        if trial in ("owner-stuck", "live-watchdog"):
            watchdog(order, trial, peer)
            return []
        # An ordinary finish confirms the exit. Both cuts must withhold it.
        withheld = trial.endswith("-unconfirmed")
        order.expect("guard-evidence", dict(transcript=True, separateExitFacts=True, withheld=withheld))
        return [("withhold-exit", 2)] if withheld else []
    if case == "lost-start-01":
        if trial == "after-entry":
            integer(order.one("watch-no-retry", "elapsedMs")["elapsedMs"], 10000, watched)
        elif trial == "before-release":
            return [("started", 2)]
        else:
            order.expect("delivery", dict(bytes=2 if trial == "mid-header" else 0,
                                          ownerReaped=True, groupReaped=True))
            return [("mid-header" if trial == "mid-header" else "released", 2)]
    if case == "pre-start-01":
        if trial == "claimed":
            return [("claimed", 2), ("prepared", 3), ("wait-committed", 3)]
        order.expect("inspect-ready", dict(exit=6))
        return [("prepared", 2)]
    if case == "stale-owner-01" and trial.startswith("stale-"):
        order.expect("submit-stale", dict(inject=trial, expectedHead=2 if trial == "stale-head" else 3,
                                          expectedEpoch=1 if trial == "stale-epoch" else 2))
        require(len(set(order.clocks)) == 1, "reporter-clock")
        return [("reporter-ready", 2), ("stale-rejected", 2), ("wait-committed", 2)]
    if trial in ("fire-first", "takeover-first", "before-fire", "after-fire"):
        start = order.clocks[0]
        cuts = [("wait-committed", 2)]
        clocks = [start]
        if trial == "fire-first":
            cuts.append(("takeover-observed", 2))
            clocks.append(start+2001)
        cuts.append(("fire-committed" if trial in ("fire-first", "after-fire") else "fire-before-commit", 2))
        clocks.append(start+2000)
        if trial == "takeover-first":
            cuts.append(("takeover-acquired", 3))
            clocks.append(start+2001)
            order.expect("check-wait", dict(head=4, epoch=3, entries=1))
            event = order.one("takeover-dispatch", "head execAfterInvokeUs")
            integer(event["head"], 7, 7)
            integer(event["execAfterInvokeUs"], 0, 1_999_999)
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
        order.expect("canonical", *(dict(bytes=c["inputBytes"], exit=c["exit"])
                                    for c in row["probes"].get("canonical", [])))
    elif case == "codec-01":
        order.expect(trial, dict(exit=2 if trial == "document-129" else 0))
    elif case == "identity-01" and trial in report.probes[case]["links"]:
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
            order.expect("admission-root-unlocked", {})
            return [("admission-committed" if trial == "after-commit" else "admission-before-commit", 1)]
        race = order.one("race-P-Q" if trial == "conflict-race" else "race-P-P", "winner mapped")
        integer(race["winner"], 0, 1)
        integer(race["mapped"], 2, 2)
        if peer_race:
            return [("peer-mapped", None)]*2
    elif case == "root-01":
        members = 1 if report.complete["command"] == "controls" else ROOT_MEMBERS[report.engine]
        if trial == "before-publication":
            return [("root-before-publication", None)]
        if trial == "after-publication":
            order.expect("publication-membership", dict(members=members))
            return [("root-published", None)]
        if trial == "first-use-race":
            other = report.contender["engine"]
            order.expect("first-waiter", dict(holder="driver", waiter=report.engine))
            order.expect("queued-both", dict(holder=report.engine, waiter=other))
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
        second.follow(READY + "worker @started kill-reap 3 3 physical-delta 3 unreleased-copy")
        second.synced()
        second.expect("physical-delta", dict(fields=8))
        second.expect("unreleased-copy", dict(head=3, healthy=True, exactDelta=True))
        second.finish([("started", 2)])
        actions = actions[:split]
    if case == "descriptor-01" and trial in ("stale-pin", "changed-handler"):
        report.substitution(row["probes"]["declarations"][0]["handler"])
    expected["probes"], exits = probe_records(report, doc, case, trial)
    fields(row, (*expected, *extra))
    same({k: row[k] for k in expected}, expected, "trial-binding")
    peer_race = renamed is not None
    order = Order(row["order"], actions)
    paused = history(row, order, case, trial)
    order.follow(script(report, case, trial, actions, paused=paused, peer_race=peer_race))
    schedule_bracket(report, order, case, trial)
    order.finish(observations(report, row, case, trial, order, exits, peer_race))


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
    order.follow("".join(f"4 4 {proof} " for proof in actions) + "4 4")
    order.synced()
    for proof in actions:
        order.expect(proof, dict(assertion=verification[proof]["assertion"]))
    order.finish([])
    return order.elapsed


# The last completed action, then the end of the log. A failure after the
# action can leave observations behind, but never the check that it failed.
FAILURES = {
    "duplicate-entry": ("takeover", "decisions"),
    "reset-timer": ("takeover", "takeover"),
    "reset-dispatch": ("takeover", "dispatch-bracket"),
    "session-drift": ("inspect-wait", "inspect-wait"),
    "forged-replay": ("start-discard", "start-discard"),
    "same-wrong-answer": ("await-terminal", "await-terminal"),
    "leaked-fence": ("worker", "@capture-before-cleanup 4"),  # public disclosure, after the private check
    "swapped-history": ("worker", "worker"),  # STARTED must validate before any dispatch
    "projection-drift": ("worker", "@capture-before-cleanup"),
    "disposition-drift": ("worker", "dispatch"),
    "admission-drift": ("takeover", "decisions"),
    "mixed-admission": ("race-P-Q", "race-P-Q"),
    "wrong-cut": ("worker", "dispatch"),  # a malformed hit is never logged
    "short-capture": ("wait-committed", "wait-committed"),
}


def interrupted(report, replay, change, trial):
    """The caught row records the innermost interrupted trial, not a full pass."""
    fields(replay, ("case", "trial", "seed", "actions", "order"))
    case = {"disposition-drift": "wire-01", "mixed-admission": "admission-01"}.get(change, "timer-replay-01")
    action, last = FAILURES[change]
    full = report.cells[case, trial][3][1:]
    actions = full[:full.index(action)+1]
    same([replay[k] for k in ("case", "trial", "seed", "actions")],
         [case, trial, 1, actions], "control-replay")
    order = Order(replay["order"], actions)
    log = script(report, case, trial, full, peer_race=change == "mixed-admission")
    order.follow(log[:log.index(f" {last} ") + 1 + len(last)])
    order.synced()
    same(order.dispatches, [3, 7][:len(order.dispatches)], "interrupted-dispatch")
    schedule_bracket(report, order, case, trial)
    if change == "same-wrong-answer":
        order.finish(timer_evidence(order, case, trial, report.mode, 2000))
        return
    cuts = [("capture-before-cleanup", 2)] if "@capture-before-cleanup" in order.tokens else []
    if change == "mixed-admission":
        cuts = [("peer-mapped", None)]*2
        order.expect("race-P-Q", dict(winner=0, mapped=2))
    if "kill-reap" in actions:
        cuts.append(("wait-committed", 2))
        order.expect("capture-cleanup", dict(scratchRemoved=True, transcriptUnlinked=True))
    if "wrong-epoch" in actions:
        order.expect("wrong-epoch", dict(refused=3))
    if "dispatch-bracket" in order.tokens:
        cuts.append(("fire-committed", 3))
        reset = change == "reset-dispatch"
        due, _ = takeover(order, trial, 2000, reset=reset, interrupted=True)
        if not reset:
            real_samples(order, trial, due)
    elif "wait-committed" in actions:
        original_due(order, 2000)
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
