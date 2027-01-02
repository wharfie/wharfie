"""Check, never repair, the three views of a named execution."""
import re
import stat
import unicodedata

from contract import (CALLER, MIB, SCHEDULES, STEPS, VECTORS, canonical, coordinates, decoded,
                      fingerprint, frames, integer, packed, require, same, sha)
from continuity import check_observation

PROBE_ERROR = dict(code="probe", name="Probe", message="failed", details={})

# A shorter opaque token can occur by chance inside an ordinary public word.
EMBEDDED_BYTES = 16


def wire_bytes(trial, path, attempt):
    """Derive the exact native stdout independently, before any launch."""
    wire = SCHEDULES["probes"]["wire-01"]
    require(re.fullmatch(r"/[a-zA-Z0-9._/-]+", str(path)), "wire-path")
    if trial.startswith("mapper-"):
        base = dict(input=dict(path=str(path)), processVersion=1)
        fault = wire["mapperFaults"]["trials"][trial]
    else:
        base = dict(protocol="wharfie.activity", protocolVersion=1, attemptId=attempt,
                    type="completed", sequence=1, result=fingerprint(path, "A"))
        if trial in wire["failures"]["trials"]:
            del base["result"]
            return packed(dict(base, type=trial, error=PROBE_ERROR))
        if trial in wire["directStdout"]:
            body = canonical(base)
            if trial == "backpressure":
                body = body[:1] + b" "*(wire["pressureBodyBytes"]-len(body)) + body[1:]
            return len(body).to_bytes(4) + body
        fault = wire["malformed"]["trials"][trial]
        if trial == "wrong-attempt":
            require(fault["frames"] == [dict(attemptId=VECTORS[10]["id"])]
                    and attempt != VECTORS[10]["id"], "foreign-attempt-vector")
    if "hex" in fault:
        return bytes.fromhex(fault["hex"])
    prefix = b""
    if trial in ("effect-request", "effect-request-failed"):
        prefix = packed(dict(fault["prependBody"], attemptId=attempt))
        require(prefix[:4] == b"\x00\x00\x01\x0b", "effect-request-length")
        if trial == "effect-request-failed":
            require(fault["base"] == "failed", "effect-request-base")
            same(wire["failures"]["error"], PROBE_ERROR, "effect-error")
            del base["result"]
            base.update(type="failed", error=PROBE_ERROR)
    suffix = b"".join(packed({**base, **change}) for change in fault["frames"])
    if trial == "effect-request-failed":
        require(suffix[:4] == b"\x00\x00\x00\xd6" and len(prefix+suffix) == 489,
                "effect-failed-length")
    return prefix + suffix + bytes.fromhex(fault.get("suffixHex", ""))


def current(status, index):
    invocation = {"READY": "RUNNABLE", "WAITING": None,
                  "STARTED": "RUNNING", "CLAIMED": "RUNNING"}.get(status, status)
    run = {"COMPLETED": "COMPLETED", "FAILED": "FAILED", "UNCERTAIN": "BLOCKED"}.get(status, "RUNNING")
    return dict(status=status, runStatus=run, invocationStatus=invocation, **coordinates(index))


def document(kind, **fields):
    return dict(schemaVersion=1, kind="wharfie.portable." + kind, **fields)


def strings(value):
    """Every decoded key and string, in document order."""
    if isinstance(value, dict):
        for key, child in value.items():
            yield key
            yield from strings(child)
    elif isinstance(value, list):
        for child in value:
            yield from strings(child)
    elif isinstance(value, str):
        yield value


def discloses(text, fence, known=()):
    """Match one whole opaque token, not a fragment it happens to share.

    The contract allows any 1..512 UTF-8 bytes. A complete string equal to
    the token is a disclosure at every length. Within a longer string only
    a token of EMBEDDED_BYTES or more is distinguishable: a fence of `e` is
    also in `schemaVersion`. Nor does a word that a correct reply must print
    show anything about a fence spelled the same way. These cases are not
    attributed to redaction. The exact comparison of every public document
    still rejects a short embedded token under that document's own rule.
    """
    if text in known:
        return False
    return text == fence or len(fence.encode()) >= EMBEDDED_BYTES and fence in text


def public(raw, secrets=(), fences=(), known=()):
    require(raw.endswith(b"\n") and raw.count(b"\n") == 1, "public-line")
    quoted = escape = False
    for char in raw[:-1].decode("utf8"):
        require(unicodedata.category(char) not in ("Cf", "Cc"), "redaction")
        if escape:
            escape = False
        elif char == "\\":
            escape = True
        elif char == '"':
            quoted = not quoted
        elif not quoted:
            require(not char.isspace(), "public-compact")
    obj = decoded(raw)

    def names(value):
        if isinstance(value, dict):
            require(not value.keys() & {"fence", "fencingToken", "fenceDigest", "actor", "sessionDigest",
                                        "admissionSessionDigest", "transcript", "input", "caller"},
                    "redaction")
        for child in value.values() if isinstance(value, dict) else value:
            if isinstance(child, (dict, list)):
                names(child)

    if isinstance(obj, (dict, list)):
        names(obj)
    for text in strings(obj):
        require(not any(s in text for s in secrets), "redaction")
        require(not any(discloses(text, f, known) for f in fences), "redaction")
    return obj


class History:
    """Fold the ordered export. Only clocks, transaction grouping and private
    fence digests are taken from factual rows; every link is independently
    derived. A later observation can extend but never rewrite a prefix.
    """

    def __init__(self, ids, path, engine, schema):
        self.ids = ids
        self.path = path
        self.store = dict(engine=engine, appId=ids.app, revisionId=ids.revision, schema=schema)
        self.original = fingerprint(path, "A")
        self.verified = dict(original=self.original, current=fingerprint(path, "B"), stable=False)
        self.prefix = []
        self.epochs = []
        self.fences = set()
        self.admission = None
        self.admission_session = None
        self.schedule = None
        self.eligible = None
        self.variant = None
        self.live_failure = False
        self.sessions = {}
        self.clocks = {}
        self.anchor = None

    def bind_clock(self, epoch, value):
        if value is not None:
            self.clocks.setdefault(epoch, {})[len(self.prefix)+1] = value

    def observe(self, snapshot, authority, *, stable=False):
        """Fold a read that may have advanced since the preceding public call."""
        require(type(snapshot["runs"]) is list and len(snapshot["runs"]) == 1, "run-membership")
        events = snapshot["runs"][0]["events"]
        require(type(events) is list and events and
                all(e["sequence"] == n for n, e in enumerate(events, 1)), "history-order")
        kinds = [e["type"] for e in events]
        epochs = self.epochs + [authority["epoch"]] * (len(events)-len(self.prefix))
        if stable:
            same(kinds, [e["type"] for e in self.prefix], "stable-head")
        self.check(snapshot, authority, kinds, epochs, stable=stable)

    def authority(self, snapshot, public):
        require("authority" in snapshot, "authority")
        stored = snapshot["authority"]
        if public is None:
            same(stored, None, "authority")
            return None
        require(type(stored) is dict, "authority")
        digest = stored.get("sessionDigest")
        if public["state"] == "IDLE":
            require("sessionDigest" in stored and digest is None, "authority-session")
        else:
            require(type(digest) is str and re.fullmatch("[a-f0-9]{64}", digest), "authority-session")
            epoch = public["epoch"]
            if epoch not in self.sessions:
                require(digest not in self.sessions.values(), "authority-session")
                if self.admission != epoch:
                    require(digest != self.admission_session, "authority-session")
                self.sessions[epoch] = digest
            require(self.sessions[epoch] == digest, "authority-session")
        expected = dict(public, sessionDigest=digest)
        same(stored, expected, "authority")
        if self.admission_session is not None:
            # Even a sample bracketing a concurrent public call cannot lose
            # or replace the already observed offline admission.
            require(len(snapshot["runs"]) == 1, "run-membership")
            receipt = snapshot["runs"][0]["receipt"]
            same([receipt.get("admissionEpoch"), receipt.get("admissionSessionDigest")],
                 [self.admission, self.admission_session], "projection")
        return expected

    def check(self, snapshot, authority, history, epochs, *, stable=False):
        ids = self.ids
        if not history:
            same(snapshot, dict(observationVersion=1, store=None, authority=None,
                                runs=[], work=[], holds=[]), "absent")
            return
        require(type(snapshot["runs"]) is list and len(snapshot["runs"]) == 1, "run-membership")
        run = snapshot["runs"][0]
        events = run["events"]
        same([e["type"] for e in events], history, "history-order")
        same(events[:len(self.prefix)], self.prefix, "immutable-prefix")
        same(epochs[:len(self.epochs)], self.epochs, "epoch-prefix")
        require(len(epochs) == len(events), "epoch-count")
        stored_authority = self.authority(snapshot, authority)
        self.admission = integer(epochs[0], "admission-epoch")
        admission_session = run["receipt"].get("admissionSessionDigest")
        require(type(admission_session) is str and re.fullmatch("[0-9a-f]{64}", admission_session),
                "projection")
        if self.admission_session is None:
            self.admission_session = self.sessions.get(self.admission, admission_session)
        require(self.admission_session == admission_session, "projection")
        receipt = dict(name=ids.name, workflowId="check", caller=CALLER,
                       input={"path": str(self.path)})
        timer, attempts, invocations, outputs = None, [], [], []
        transaction, index, status, previous = 0, 0, None, None
        seen_fences = set()
        views = []

        def ready(i, value):
            invocations.append(dict(invocationId=ids.inv[i], activityId=STEPS[i],
                                    stepId=STEPS[i], input=value, status="RUNNABLE", generation=0))

        for seq, (event, kind, epoch) in enumerate(zip(events, history, epochs), 1):
            observed = integer(event["observedAtUnixMs"], "observation-time", 0)
            times = self.clocks.get(epoch, {})
            active = max((first for first in times if first <= seq), default=None)
            if active is not None:
                require(observed == times[active], "event-clock")
            tx = integer(event["transaction"], "transaction")
            shared = (previous, kind) in {("TIMER_FIRED", "CLAIMED"), ("CLAIMED", "STARTED")}
            require(tx == transaction + 1 or (shared and tx == transaction), "transaction")
            transaction, previous = tx, kind
            acted = index
            reported = event["body"]
            if kind == "ADMITTED":
                require(seq == 1 and status is None, "one-receipt")
                body = dict(**receipt, planId=ids.plan)
                ready(0, receipt["input"])
                status = "READY"
            elif kind == "CLAIMED":
                require(status == "READY", "ready-claim")
                generation = invocations[-1]["generation"] + 1
                digest = reported["fenceDigest"]
                require(re.fullmatch("[0-9a-f]{64}", digest) and digest not in seen_fences, "fence")
                seen_fences.add(digest)
                body = dict(invocationId=ids.inv[index], attemptId=ids.attempt(index, generation),
                            generation=generation, fenceDigest=digest)
                invocations[-1].update(status="RUNNING", generation=generation)
                status = "CLAIMED"
                attempts.append(dict(**body, epoch=epoch, status=status,
                                     startDigest=None, settlement=None))
            elif kind == "STARTED":
                require(status == "CLAIMED" and epoch == attempts[-1]["epoch"], "claim-start")
                body = {k: attempts[-1][k] for k in (
                    "invocationId", "attemptId", "generation", "fenceDigest")}
                status = attempts[-1]["status"] = "STARTED"
                masked = dict(protocol="wharfie.activity", protocolVersion=1,
                              type="start", attemptId=body["attemptId"],
                              revisionId=ids.revision, runId=ids.run, activityId=STEPS[index],
                              invocationId=ids.inv[index], input=invocations[-1]["input"],
                              caller=CALLER, fenceDigest=body["fenceDigest"])
                attempts[-1]["startDigest"] = sha(canonical(masked))
                if index == 2:
                    require(observed >= timer["firedAtUnixMs"], "dispatch-order")
                    require(self.eligible is None or observed == self.eligible, "dispatch-clock")
            elif kind == "FAILED":
                require(status == "STARTED" and epoch == attempts[-1]["epoch"] and
                        self.variant in ("failed", "protocol-failed") and index == 0, "failed-outcome")
                status = attempts[-1]["status"] = invocations[-1]["status"] = "FAILED"
                body = dict(invocationId=ids.inv[0], attemptId=attempts[-1]["attemptId"],
                            type=self.variant, error=PROBE_ERROR)
                reply = dict(protocol="wharfie.activity", protocolVersion=1, sequence=1,
                             attemptId=body["attemptId"], type=self.variant, error=PROBE_ERROR)
                attempts[-1]["settlement"] = dict(startDigest=attempts[-1]["startDigest"],
                    framesDigest=sha(canonical([reply])), terminalDigest=sha(canonical(reply)),
                    leaderExitCode=0, stdoutEnded=True, reporterStopped=True, groupExited=True)
            elif kind == "COMPLETED":
                require(status == "STARTED" and epoch == attempts[-1]["epoch"], "one-outcome")
                attempts[-1]["status"] = invocations[-1]["status"] = "COMPLETED"
                value = self.original if index == 0 else self.verified
                reply = dict(protocol="wharfie.activity", protocolVersion=1,
                             attemptId=attempts[-1]["attemptId"], type="completed",
                             sequence=1, result=value)
                attempts[-1]["settlement"] = dict(startDigest=attempts[-1]["startDigest"],
                    framesDigest=sha(canonical([reply])), terminalDigest=sha(canonical(reply)),
                    leaderExitCode=0, stdoutEnded=True, reporterStopped=True, groupExited=True)
                same(reported["value"], value, "fingerprint-a" if index == 0 else "fingerprint-b")
                outputs.append(dict(**coordinates(index), value=value))
                body = dict(invocationId=ids.inv[index], attemptId=attempts[-1]["attemptId"],
                            value=value, timer=None)
                if index == 0:
                    require(self.schedule is None or observed == self.schedule, "schedule-clock")
                    due = integer(observed + ids.delay, "timer-overflow")
                    timer = dict(timerId=ids.timer, scheduledAtUnixMs=observed,
                                 dueAtUnixMs=due, firedAtUnixMs=None)
                    same(reported["timer"], timer, "original-due")
                    body["timer"] = timer.copy()
                    status, index = "WAITING", 1
                else:
                    status = "COMPLETED"
            elif kind == "TIMER_FIRED":
                require(status == "WAITING" and timer["firedAtUnixMs"] is None, "one-fire")
                require(observed >= timer["dueAtUnixMs"], "early-fire")
                require(self.eligible is None or observed == self.eligible, "fire-clock")
                timer["firedAtUnixMs"] = observed
                value = dict(scheduledAt=timer["scheduledAtUnixMs"],
                             dueAt=timer["dueAtUnixMs"], firedAt=observed)
                body = dict(timerId=ids.timer, value=value)
                outputs.append(dict(**coordinates(1), value=value))
                ready(2, self.original)
                status, index = "READY", 2
            else:
                require(kind == "ABANDONED" and status in ("STARTED", "CLAIMED")
                        and epoch == attempts[-1]["epoch"] + int(not self.live_failure), "abandon")
                begun = status == "STARTED"
                body = dict(invocationId=ids.inv[index], attemptId=attempts[-1]["attemptId"],
                            started=begun)
                attempts[-1]["status"] = "ABANDONED"
                status = "UNCERTAIN" if begun else "READY"
                invocations[-1]["status"] = "UNCERTAIN" if begun else "RUNNABLE"
            same(event, dict(sequence=seq, transaction=tx, type=kind, observedAtUnixMs=observed,
                             epoch=epoch, **coordinates(acted), body=body), "event")
            if seq == len(events) or events[seq]["transaction"] != tx:
                visible = None if status != "WAITING" else dict(
                    timerId=ids.timer, dueAtUnixMs=timer["dueAtUnixMs"])
                views.append((seq, document("inspect", scope=ids.scope, authority=authority,
                                            current=current(status, index), timer=visible)))

        work = []
        if status not in ("COMPLETED", "FAILED", "UNCERTAIN"):
            if status == "WAITING":
                kind, target, due = "TIMER", ids.timer, timer["dueAtUnixMs"]
            elif status == "READY":
                kind, target, due = "ACTIVITY", ids.inv[index], None
            else:
                kind, target, due = "RECOVERY", attempts[-1]["attemptId"], None
            work.append(dict(runId=ids.run, revisionId=ids.revision, head=len(events),
                             continuationId=ids.cont[index], kind=kind, targetId=target,
                             dueAtUnixMs=due))
        self.current = current(status, index)
        self.timer, self.outputs, self.attempts = timer, outputs, attempts
        disposition = {"READY": "ACTIVITY_RUNNABLE", "CLAIMED": "ACTIVITY_RUNNING",
                       "STARTED": "ACTIVITY_RUNNING", "WAITING": "TIMER_WAITING",
                       "UNCERTAIN": "ACTIVITY_UNCERTAIN", "COMPLETED": "COMPLETED",
                       "FAILED": "PROTOCOL_FAILED" if self.variant == "protocol-failed" else "FAILED"}
        projection = dict(scope=ids.scope, planId=ids.plan, definition=ids.definition,
                          receipt=dict(**receipt, admissionEpoch=self.admission,
                                       admissionSessionDigest=self.admission_session), head=len(events),
                          events=events, cursor=dict(continuationId=ids.cont[index], current=self.current,
                                                     disposition=disposition[status]),
                          invocations=invocations, attempts=attempts, timer=timer, outputs=outputs)
        if timer is not None and run["timer"] is not None:
            same(run["timer"]["dueAtUnixMs"], timer["dueAtUnixMs"], "original-due")
        same(snapshot, dict(observationVersion=1, store=self.store, authority=stored_authority,
                             runs=[projection], work=work, holds=[]), "projection")
        self.anchor = check_observation(self.anchor, snapshot, stable=stable)
        self.views = views
        self.prefix, self.epochs = events, epochs

    def inspect(self, authority):
        timer = None
        if self.current["status"] == "WAITING":
            timer = dict(timerId=self.ids.timer, dueAtUnixMs=self.timer["dueAtUnixMs"])
        return document("inspect", scope=self.ids.scope, current=self.current,
                        authority=authority, timer=timer)

    def start(self, replay):
        return document("start", scope=self.ids.scope, current=self.current,
                        name=self.ids.name, workflowId="check", replayed=replay)

    def output(self):
        terminal = None
        if self.current["status"] == "COMPLETED":
            terminal = dict(type="completed", result=self.verified)
        elif self.current["status"] == "FAILED":
            terminal = dict(type=self.variant, error=PROBE_ERROR)
        return document("output", scope=self.ids.scope, authority="none", authoritative=False,
                        disclosure="application-sensitive-unredacted", integrity={"verified": True},
                        snapshot=dict(runKind="workflow", status=self.current["runStatus"],
                                      lastSequence=len(self.prefix)),
                        outputs=self.outputs, terminal=terminal)

    def words(self, authority):
        """Strings a correct reply from this run may print, whatever the fence says."""
        states = [current(status, i) for i in range(len(STEPS)) for status in
                  ("READY", "CLAIMED", "STARTED", "WAITING", "COMPLETED", "FAILED", "UNCERTAIN")]
        return set(strings([self.start(True), self.inspect(authority), self.output(), states,
                            dict(timerId=self.ids.timer, dueAtUnixMs=0), ["ACTIVE", "DRAINING", "IDLE"],
                            document("worker", epoch=0), document("drain", epoch=0)]))

    def physical(self, observer, indices, *, held=False, killed=False, interruption=None):
        """Bind each actual app start to the independent journal AND ledger."""
        root = observer.witness
        ids = self.ids

        def journal(name, limit=65536):
            path = root / name
            info = path.lstat()
            require(info.st_mode == stat.S_IFREG | 0o600 and info.st_size <= limit, "journal")
            with path.open("rb") as src:
                data = src.read(limit + 1)
            require(len(data) == info.st_size, "journal-race")
            return data

        def rows(name):
            data = journal(name)
            require(not data or data.endswith(b"\n"), "torn-row")
            return [decoded(line) for line in data.split(b"\n")[:-1]]

        entries = rows("entries")
        starts = [event for event in self.prefix if event["type"] == "STARTED"]
        apps = observer.apps
        inits = rows("init")
        helpers = rows("helpers")
        same(helpers, [dict(attemptId=ids.attempt(0), pid=h.pid, pgid=h.group)
                       for h in observer.helpers], "helper-observation")
        require(journal("helper-ready") == b"\x01" * len(helpers), "helper-synced")
        if interruption in ("started", "released", "mid-header"):
            require(len(indices) == len(starts) and len(starts) > 0, "interrupted-start")
            indices, starts = indices[:-1], starts[:-1]
            if interruption != "started":
                require(len(apps) == len(starts) + 1, "interrupted-release")
                last, apps = apps[-1], apps[:-1]
                require(last.pid in observer.exits and last.parent in observer.exits, "guard-exit")
                observer.stopped(last, -9)
                if len(inits) == len(starts) + 1:
                    same(inits.pop(), dict(pid=last.pid), "interrupted-init")
            killed = False
        if interruption in ("guard-finished", "wire"):
            killed = False
        require(len(indices) == len(entries) == len(apps) == len(starts), "entry-bijection")
        same(inits, [{"pid": app.pid} for app in apps], "initializer")
        require(journal("synced") == b"\x01" * len(indices), "entry-sync")
        raw = journal("wire", 4 * (MIB + 4))
        if interruption == "wire" and self.live_failure:
            offset = 4 + int.from_bytes(raw[:4])
            traffic = list(frames(raw[:offset]))
            require(len(traffic) == 1, "invalid-start")
            require(raw[offset:] == wire_bytes(self.variant, self.path, ids.attempt(0)), "fault-bytes")
            traffic.append(None)
        else:
            traffic = list(frames(raw))
        require(len(traffic) == 2 * len(indices) - int(held or killed), "wire-count")
        cursor = 0
        for n, (app, index, row) in enumerate(zip(apps, indices, starts)):
            attempt = row["body"]["attemptId"]
            same(entries[n], dict(activityId=STEPS[index], attemptId=attempt), "entry-bijection")
            start = traffic[n*2]
            token = start["fencingToken"]
            require(type(token) is str and 1 <= len(token.encode()) <= 512
                    and sha(token.encode()) == row["body"]["fenceDigest"], "physical-fence")
            self.fences.add(token)
            common = dict(protocol="wharfie.activity", protocolVersion=1, attemptId=attempt)
            selected = self.original if index == 2 else {"path": str(self.path)}
            same(start, dict(**common, type="start", revisionId=ids.revision, runId=ids.run,
                              invocationId=ids.inv[index], activityId=STEPS[index],
                              fencingToken=token, input=selected, caller=CALLER), "physical-start")
            end = cursor + 4 + int.from_bytes(raw[cursor:cursor+4])
            observer.check_no_reply(app, raw[cursor:end], held=held)
            cursor = end + 4 + int.from_bytes(raw[end:end+4])
            if held:
                require(app.pid in observer.live and app.parent in observer.live, "live-guard")
            else:
                observer.stopped(app, -9 if killed else int(self.variant == "bad-exit"))
                observer.ordinary_output(app, b"" if killed else raw[end:cursor])
                if interruption == "wire" and self.live_failure:
                    continue
                if self.variant in ("failed", "protocol-failed"):
                    same(traffic[n*2+1], dict(**common, type=self.variant, sequence=1,
                                              error=PROBE_ERROR), "physical-failure")
                    continue
                if not killed:
                    result = self.original if index == 0 else self.verified
                    same(traffic[n*2+1], dict(**common, type="completed", sequence=1,
                                             result=result), "physical-terminal")
        return raw
