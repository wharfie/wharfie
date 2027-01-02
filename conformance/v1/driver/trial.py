"""Driver-owned staging, operator calls and stable three-view checkpoints."""
from contextlib import contextmanager
import hashlib
import os
from pathlib import Path
import shutil
import stat
import tempfile
import time

from contract import (HERE, IDs, MANIFEST, MIB, SCHEDULES, WATCHDOG, canonical, decoded,
                      integer, measured, read, require, same, schedule, sha)
from oracle import History, document, public
from processes import (Command, EntryAudit, Observer, SETTING, SIGNAL_CALLS, accepted_bytes, buffers,
                       compose, guard_signals, int32, launch_audit, opened, signal_target, until)

HISTORY = MANIFEST["history"]
NEGATIVE = MANIFEST["negative"]["history"]
SENTINEL = "private-witness-sentinel"


def auth(epoch, state="ACTIVE"):
    return dict(epoch=epoch, state=state)


def sync_dir(path):
    fd = os.open(path, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def create(path, data):
    with path.open("xb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())


def correlate():
    """Lower/upper bounds on realtime minus monotonic, in nanoseconds.

    Each sample is a complete proof, but a pause inside one widens it. Keep
    the tightest of a few consecutive ones. An engine's own margin can be a
    single millisecond, and our scheduling must not consume it.
    """
    samples = []
    for _ in range(8):
        lower = time.monotonic_ns()
        reading = time.time_ns()
        upper = time.monotonic_ns()
        samples.append((reading-upper, reading-lower))
    # Only a step of the wall clock can make two of them exclude each other.
    require(max(lo for lo, _ in samples) <= min(hi for _, hi in samples), "clock-step")
    return min(samples, key=lambda sample: sample[1]-sample[0])


def build(args):
    descriptor = read(MANIFEST["descriptor"])
    descriptor["engine"] = args.engine
    descriptor["inputs"].update(
        source=measured(HERE / "witness.go")["sha256"],
        dependencies=sha(canonical(dict(stdlib=args.go, cgo=False, modules=[]))),
        runtime=measured(args.runtime_lock)["sha256"],
        loader=measured(args.loader_lock)["sha256"])
    if getattr(args, "long_delay", False):
        descriptor["contract"]["workflows"]["check"]["steps"][1]["delayMs"] = MANIFEST["promotionDelayMs"]
    descriptor["payloads"] = dict(engine=measured(args.program), handler=measured(args.handler))
    args.descriptor = descriptor
    args.locks = {"engine": descriptor["payloads"]["engine"],
                  "handler": descriptor["payloads"]["handler"], "reader": measured(args.reader)}
    if not args.release:
        args.locks["verifier"] = measured(args.verifier)
        if getattr(args, "probe", None):
            args.locks["probe"] = measured(args.probe)
    args.descriptor_hash = sha(canonical(descriptor))
    return args


@contextmanager
def fresh(build, case, trial, *, name="check", path=None):
    with tempfile.TemporaryDirectory(prefix=SENTINEL + "-") as private:
        t = Trial(build, Path(private), case, trial, name, path)
        try:
            yield t
            require(not t.observer.commands and not t.observer.live, "live-processes")
            require(not t.observer.io_stops, "io-exit-missing")
            t.observer.scratch.complete()
            helper = (case == "guard-01" and trial != "owner-finish"
                      or (case, trial) == ("wire-01", "helper"))
            require(len(t.observer.helpers) == int(helper) and
                    len(t.observer.cli) == int(case == "cli-01"), "role-count")
            t.verify_stage()
        except Exception as failure:
            # Keep the innermost interrupted order, not argv, data or replies.
            # Do not call trace(): its complete-schedule check would mask the
            # first failure of a deliberately incomplete execution.
            if not hasattr(failure, "replay"):
                failure.replay = t.interrupted()
            raise
        finally:
            t.observer.close()


class Trial:
    def __init__(self, build, base, case, trial, name, path):
        self.build = build
        self.base = base
        self.path = path or base / MANIFEST["path"]
        self.other = base / MANIFEST["otherPath"]
        self.witness = base / MANIFEST["witness"]
        self.root, self.stage = base / "root", base / "stage"
        for folder in (self.witness, self.root, self.stage):
            folder.mkdir(0o700)
        for name_of_log in ("init", "entries", "wire", "synced", "helpers", "helper-ready",
                            "header", "fragments"):
            (self.witness / name_of_log).touch(0o600)
        for source, target in ((build.program, "engine"), (build.handler, "handler")):
            shutil.copyfile(source, self.stage / target)
            (self.stage / target).chmod(0o500)
        self.descriptor = self.stage / "descriptor.json"
        create(self.descriptor, canonical(build.descriptor))
        self.descriptor.chmod(0o400)
        self.verify_stage()
        self.env = {"WHARFIE_PORTABLE_DESCRIPTOR": str(self.descriptor),
                    "WHARFIE_PORTABLE_DESCRIPTOR_SHA256": build.descriptor_hash,
                    "WHARFIE_DATA_ROOT": str(self.root)}
        self.ids = IDs(build.descriptor, name)
        self.history = History(self.ids, self.path, build.engine, build.schema)
        self.observer = Observer(self.stage / "handler", self.witness, build.locks["handler"]["sha256"])
        self.observer.allow_cli = case == "cli-01"
        self.observer.dispatch = self.dispatch
        self.observer.check_start = self.check_start
        self.dispatched = set()
        self.case, self.trial = case, trial
        self.log = []
        self.archive = []  # exact private calls; only `log` is exported
        # The last private read and hit, before any check. Calibration must
        # compare what the judge actually rejected, never a second sample.
        self.observed = self.received = None
        self.operator_env = {}
        self.actions = []
        self.mapper_count = 0
        self.interruption = None
        self.binding = {}
        self.begin = time.monotonic()
        self.mark("fresh")

    def verify_stage(self):
        require(measured(self.descriptor)["sha256"] == self.build.descriptor_hash, "descriptor-lock")
        for role, trusted in self.build.locks.items():
            path = self.stage / role if role in ("engine", "handler") else getattr(self.build, role)
            require(measured(path) == trusted, "stage-lock")

    def mark(self, action, **facts):
        self.actions.append(action)
        self.note(action, **facts)

    def note(self, action, **facts):
        self.log.append(dict(action=action, ms=int((time.monotonic()-self.begin)*1000), **facts))

    def interrupted(self):
        """The redacted order so far, without requiring a complete schedule."""
        return dict(case=self.case, trial=self.trial, seed=1, actions=self.actions.copy(),
                    order=self.log.copy())

    def write(self, label, *, record=True):
        raw = MANIFEST["files"][label]["utf8"].encode()
        if label == "A":
            create(self.path, raw)
            if record:
                self.mark("write-A")
        else:
            replacement = self.path.with_name("replacement")
            create(replacement, raw)
            os.replace(replacement, self.path)
            self.mark("replace-B")
        sync_dir(self.path.parent)
        require(self.path.read_bytes() == raw, "fixture-content")

    def select_other(self):
        require(not self.history.prefix, "changed-admission")
        self.path, self.other = self.other, self.path
        self.history = History(self.ids, self.path, self.build.engine, self.build.schema)

    def cut(self, boundary, epoch, attempt=None):
        require(not self.build.release, "release-control")
        return self.key(boundary, epoch, attempt)

    def key(self, boundary, epoch, attempt=None):
        return dict(case=self.case, boundary=boundary, runId=self.ids.run,
                    occurrence=1, attemptId=attempt, epoch=epoch)

    def hit(self, proc, *, clock=None, end=None):
        header, data = self.received = proc.hit(end or until(), clock)
        key = header["hit"]
        self.note(key["boundary"], occurrence=key["occurrence"], epoch=key["epoch"],
                  clock=header["nowUnixMs"])
        return header, data

    def command(self, op, *, epoch=None, path=None, argv=None, overrides=None, **kwargs):
        if self.case == "drain-01" and op in ("takeover", "drain") and epoch <= self.epoch:
            # Even a successful SIGCONT could leave the entire export and
            # process tree intact. Observe attempted sends by the old command.
            def refusal(pid, number, args):
                if number in (129, 297):  # rt_sigqueueinfo, rt_tgsigqueueinfo
                    sig = int32(args[1 if number == 129 else 2])
                else:
                    _, sig = signal_target(pid, number, args)
                require(sig == 0, "stale-signal")

            if epoch < self.epoch or self.authority["state"] == "IDLE":
                kwargs["audit"] = compose(EntryAudit((*SIGNAL_CALLS, 129, 297), refusal), kwargs.get("audit"))
        if op in ("worker", "takeover"):
            kwargs["audit"] = compose(launch_audit(self.observer), kwargs.get("audit"))
        if op in ("start", "worker", "takeover"):
            kwargs["audit"] = compose(kwargs.get("audit"), self.observer.scratch)
        if argv is None:
            tokens = dict(N=self.ids.name, P=str(path if path is not None else self.path), E=str(epoch))
            argv = [tokens.get(arg, arg) for arg in MANIFEST["commands"][op]]
        env = {**self.env, SETTING: str(self.witness), "OPERATOR_SENTINEL": SENTINEL}
        # Only executing work may depend on an activity setting.
        idle = self.operator_env if op in ("start", "inspect", "output", "drain") else {}
        for k, v in {**idle, **(overrides or {})}.items():
            if v is None:
                env.pop(k, None)
            else:
                env[k] = v
        return Command(self.observer, [self.stage / "engine", *argv], env,
                       limit=64*MIB+1 if op == "output" else 65537, **kwargs)

    def read_public(self, cmd, raw, output=False):
        secrets = [SENTINEL, "alpha\n", "bravo\n"]
        if output:
            secrets.remove(SENTINEL)  # expected only as part of the exact application path
        fences = self.history.fences
        value = public(raw, secrets, fences, self.history.words(self.authority) if fences else ())
        require(not cmd.err, "public-stderr")
        return value

    def finish(self, cmd, *, expected=0, error=None, end=None, output=False):
        code, raw, err = cmd.finish(end or cmd.begin + WATCHDOG)
        self.archive.append((cmd.argv, code, raw, err))
        require(code == expected, "exit-code")
        if expected:
            require(raw == b"" and err == ((error+"\n").encode() if error else b""), "redaction")
            return None
        return self.read_public(cmd, raw, output)

    def call(self, op, *, expected=0, error=None, end=None, caller_observes=False, **kwargs):
        bracket = (self.history.prefix and not caller_observes and (op != "drain" or expected)
                   and (kwargs.get("overrides") or {}).get("WHARFIE_DATA_ROOT", str(self.root))
                   == str(self.root))
        if bracket:
            self.observe(stable=True)
        cmd = self.command(op, **kwargs)
        reply = self.finish(cmd, expected=expected, error=error, end=end, output=op == "output")
        if bracket:
            self.observe(stable=True)
        if op == "start":
            self.mapper_count += 1
            require(len(self.observer.mappers) == self.mapper_count, "map-once")
            mapper = self.observer.mappers[-1]
            require(mapper.argv[1:] == cmd.argv[cmd.argv.index("--")+1:], "mapper")
            self.observer.stopped(mapper, 2 if error == "MAPPER" else 0)
            require(not mapper.scratch.exists(), "mapper-cleanup")
        return reply

    def snapshot(self, env=None):
        self.observer.release_dispatch()
        require(not self.observer.reading, "overlapping-read")
        if self.observer.pending_release:
            # An independent poll between pump batches must also leave
            # the grant's first return stop clear of reader startup.
            self.observer.wait(lambda: self.observer.pending_release is None, until(), "release-bracket")
        self.observer.reading = True
        try:
            cmd = Command(self.observer, [self.build.reader], env or self.env, limit=16*MIB)
            status, raw, err = cmd.finish(cmd.begin + WATCHDOG)
        finally:
            self.observer.reading = False
        require(status == 0 and not err, "reader")
        snapshot = self.observed = decoded(raw)
        if self.real_timer():
            for run in snapshot["runs"]:
                timer = run["timer"]
                if timer and timer["firedAtUnixMs"] is not None:
                    require(integer(timer["firedAtUnixMs"], "early-fire") <= cmd.stdout_ms,
                            "early-fire")
        return snapshot

    def real_timer(self):
        return ((self.case.startswith("timer-replay-") and self.trial in ("before", "after"))
                or (self.case == "wire-01" and self.trial in SCHEDULES["probes"]["wire-01"]["directStdout"]))

    def observe(self, *, stable=False, env=None):
        snapshot = self.snapshot(env)
        self.history.observe(snapshot, self.authority, stable=stable)
        return snapshot

    def check_start(self, worker, *, with_digest=False):
        require(worker.epoch == self.epoch and worker.line == worker.out, "dispatch-owner")
        self.observe()
        last = self.history.prefix[-1]
        require(last["type"] == "STARTED" and last["epoch"] == worker.epoch, "dispatch-start")
        self.check_grant(worker, last)
        if with_digest:
            # History has independently derived the complete masked start
            # and matched it against the reader's authenticated attempt.
            return last["body"]["attemptId"], self.history.attempts[-1]["startDigest"]
        return last["body"]["attemptId"]

    def check_grant(self, worker, started):
        """A real STARTED sample precedes its commit, hence the grant's send entry."""
        if worker.clock is not None:
            return  # a fixed workflow clock need not follow host time
        from schedules import due_bounds, provably_early
        # Use the latest plausible Unix time of that stop. Waiting for the
        # exec would let a slow guard turn a future stamp into a past one.
        bounds = due_bounds(started["observedAtUnixMs"], worker.offset, correlate(), self.ids.delay)
        require(not provably_early(worker.releases[-1].at, bounds), "future-start")

    def dispatch(self, app, worker):
        # Repeat the launch-time proof before allowing the new image to run.
        attempt = self.check_start(worker)
        require(attempt not in self.dispatched, "duplicate-release")
        self.dispatched.add(attempt)
        self.note("dispatch", head=len(self.history.prefix), epoch=worker.epoch,
                  afterAckUs=int((app.at-worker.ack)*1e6))

    def check(self, authority=None, history=(), epochs=(), indices=(), *, held=False,
              killed=False, snapshot=None, stable=False):
        snap = self.snapshot() if snapshot is None else snapshot
        self.history.check(snap, authority, history, epochs, stable=stable)
        self.history.physical(self.observer, indices, held=held, killed=killed,
                              interruption=self.interruption)
        require(self.mapper_count == len(self.observer.mappers), "unexpected-mapper")
        self.note("checkpoint", head=len(history), entries=len(indices),
                  epoch=authority["epoch"] if authority else None)
        return snap

    def admit(self, full=False):
        self.check()
        if full:
            self.call("inspect", expected=3, error="NOT_FOUND")
            self.check()
            self.mark("inspect-missing")
            self.call("start", path="relative", expected=2, error="MAPPER")
            self.check()
            self.mark("invalid-mapper")
        self.write("A")
        response = self.call("start")
        self.admitted(response)
        self.mark("start-discard" if full else "start")
        if full:
            self.replay()
            self.conflict()

    def admitted(self, response, *, snapshot=None):
        if snapshot is None:
            snapshot = self.snapshot()
        self.admission = integer(snapshot["authority"]["epoch"], "offline-epoch", high=1)
        self.epoch = self.admission
        self.authority = auth(self.epoch, "IDLE")
        self.check(self.authority, HISTORY[:1], [self.admission], snapshot=snapshot)
        same(response, self.history.start(False), "creation-replay")

    def replay(self, label="start-replay"):
        result = self.call("start")
        same(result, self.history.start(True), "creation-replay")
        self.stable()
        self.mark(label)

    def conflict(self, label="conflict"):
        self.call("start", path=self.other, expected=4, error="CONFLICT")
        self.stable()
        self.mark(label)

    def stable(self, *, stable=True, **kwargs):
        if self.history.current["status"] == "UNCERTAIN" and not kwargs.get("held"):
            kwargs["killed"] = True
        starts = [e["stepIndex"] for e in self.history.prefix if e["type"] == "STARTED"]
        return self.check(self.authority, [e["type"] for e in self.history.prefix],
                          self.history.epochs, starts, stable=stable, **kwargs)

    def acquire(self, *, takeover=False, cuts=(), clock=None, offer=(), audit=None):
        op = "takeover" if takeover else "worker"
        if self.case == "guard-01" and self.trial in ("owner-stuck", "live-watchdog") and not takeover:
            audit = compose(audit, guard_signals(self.observer))
        worker = self.command(op, epoch=self.epoch, cuts=cuts, clock=clock, offer=offer, audit=audit)
        return self.receipt(worker, op)

    def receipt(self, worker, op):
        def acquired(command):
            require(command.proc.returncode is None, "acquisition-alive")
            # A line that never stopped at the audit has no order against its
            # commit. Fail it instead of skipping the check.
            require(self.observer.check_receipt is None or command.acquired, "acquisition-commit")
            command.line = bytes(command.out)
            command.offset = correlate()  # no grant can precede this receipt
            command.epoch = self.epoch + 1
            same(self.read_public(command, command.line), document("worker", epoch=command.epoch),
                 "worker-epoch")
            self.epoch = command.epoch
            self.authority = auth(self.epoch)
            command.on_clock = lambda value: self.history.bind_clock(command.epoch, value)
            command.on_clock(command.clock)
            self.mark(op, epoch=self.epoch, bracket=[command.unix_ms, command.receipt_ms])

        worker.on_receipt = acquired
        self.observer.wait(lambda: worker.ack is not None or worker.out_end, worker.begin+WATCHDOG)
        require(worker.ack is not None and worker.proc.returncode is None, "acquisition-alive")
        self.observe()
        return worker

    def stop(self, worker, code, error=None):
        result = worker.finish()
        self.archive.append((worker.argv, *result))
        err = (error + "\n").encode() if error else b""
        require(result == (code, worker.line, err), "worker-exit")

    def kill(self, worker):
        worker.kill()
        self.stop(worker, -9)
        self.mark("kill-reap", epoch=self.epoch)

    def request_drain(self, worker, *, audit=None):
        self.observer.pump()
        require(worker.epoch == self.epoch and self.observer.running(worker), "drain-worker")
        command = self.command("drain", epoch=self.epoch, audit=audit)
        # The new command cannot run past exec until we resume pumping.
        require(self.observer.running(worker), "drain-worker")
        return command

    def drain(self, worker):
        idle = auth(self.epoch, "IDLE")
        accepted = bytearray()

        def reply(pid, number, args):
            target = opened(f"/proc/{pid}/fd/{int32(args[0])}", os.stat)
            if not os.path.samestat(target, os.fstat(command.proc.stdout.fileno())):
                return
            vectors = buffers(pid, number, args)
            if not any(length for _, length in vectors):
                return
            if not accepted:
                # Hold the first write to the actual stdout pipe, including
                # aliases. Neither a later fragment nor process exit can
                # turn a premature success into evidence of release.
                expected = dict(self.history.anchor, authority=dict(idle, sessionDigest=None))
                same(self.snapshot(), expected, "drain-release")

            def written(size):
                if size > 0:
                    accepted.extend(accepted_bytes(pid, vectors, size, command.limit-len(accepted)))

            return written

        command = self.request_drain(worker, audit=EntryAudit((1, 20), reply))
        same(self.finish(command), document("drain", epoch=self.epoch), "drain")
        require(accepted == command.out, "drain-reply")
        self.authority = idle
        self.stable(stable=False)
        self.stop(worker, 0)
        self.stable()
        require(not self.observer.live, "surviving-process")
        self.observer.scratch.complete()
        self.mark("drain", epoch=self.epoch)

    def inspect(self, *, before=None, **kwargs):
        # In a stable sequence the previous full post-check is also the next
        # pre-check. Don't launch extra readers inside the 500 ms ACK window.
        if before is None:
            before = self.stable(**kwargs)
        expected = self.history.inspect(self.authority)
        result = self.call("inspect", caller_observes=True)
        if expected["timer"] is not None and result["timer"] is not None:
            same(result["timer"]["dueAtUnixMs"], expected["timer"]["dueAtUnixMs"], "original-due")
        same(result, expected, "inspect")
        after = self.stable(**kwargs)
        same(after, before, "inspect-mutation")
        return after

    def refuse_owner(self, before, op, epoch, reason, **kwargs):
        self.call(op, epoch=epoch, expected=4, error=reason, caller_observes=True)
        after = self.stable(**kwargs)
        same(after, before, "refusal-mutation")
        return after

    def poll(self, end, *, after_fire=False):
        self.observe()
        self.observer.release_dispatch()
        lower = len(self.history.prefix)
        cmd = self.command("inspect")
        result = self.finish(cmd, end=end)
        self.poll_ms = cmd.stdout_ms
        self.observe()
        if self.real_timer() and result["current"]["status"] != "WAITING" and lower >= 4:
            fired = self.history.timer["firedAtUnixMs"]
            require(fired is not None and fired <= self.poll_ms, "early-fire")
        require(not (after_fire and result["current"]["status"] == "WAITING"), "committed-fire")
        # Only a whole committed prefix between the reads is possible.
        # A co-committed claim cannot be inspected on its own.
        require(any(n >= lower and canonical(result) == canonical(view)
                    for n, view in self.history.views), "poll-projection")
        return result

    def progress(self, target, end, *, after_fire=False):
        while True:
            result = self.poll(end, after_fire=after_fire)
            status = result["current"]["status"]
            if status == target:
                return result
            require(status not in ("COMPLETED", "FAILED", "UNCERTAIN"), "poll-terminal")
            time.sleep(.02)

    def output(self):
        response = self.call("output")
        if self.history.current["status"] == "COMPLETED":
            same(response["terminal"]["result"], self.history.verified, "fingerprint-b")
        same(response, self.history.output(), "output")
        self.stable()
        self.mark("output")
        return response

    def subject(self):
        return dict(revision=self.ids.revision, delayMs=self.ids.delay,
                    stagedVariant=getattr(self.build, "handler_variant", "ordinary"),
                    engine=self.build.engine, buildMode="release" if self.build.release else "instrumented",
                    descriptorSha256=self.build.descriptor_hash,
                    engineSha256=self.build.locks["engine"]["sha256"],
                    witnessSha256=self.build.locks["handler"]["sha256"])

    def trace(self):
        if self.trial in SCHEDULES["cuts"].get(self.case, {}):
            same(self.actions, schedule(self.case, self.trial), "cut-order")
        return dict(case=self.case, trial=self.trial, seed=1, **self.subject(),
                    probes=self.binding.copy(),
                    starts=len(self.observer.apps), entries=(self.witness / "synced").stat().st_size,
                    transactions=[e["transaction"] for e in self.history.prefix],
                    actions=self.actions.copy(), order=self.log.copy())


def contents(root):
    """Bound the whole private comparison, including unreferenced files."""
    entries = {}
    remaining = 512*MIB
    flags = os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW | os.O_NONBLOCK

    def visit(directory, prefix, depth):
        nonlocal remaining
        require(depth <= 32, "root-depth")
        with os.scandir(directory) as listing:
            for item in listing:
                require(len(entries) < 4096, "root-count")
                name = prefix + item.name
                info = item.stat(follow_symlinks=False)
                folder = stat.S_ISDIR(info.st_mode)
                require(folder or stat.S_ISREG(info.st_mode), "root-membership")
                fd = os.open(item.name, flags | (os.O_DIRECTORY if folder else 0), dir_fd=directory)
                try:
                    require(os.path.samestat(info, os.fstat(fd)), "root-replaced")
                    if folder:
                        entries[name] = (info.st_mode, None)
                        visit(fd, name+"/", depth+1)
                    else:
                        remaining -= info.st_size
                        require(remaining >= 0, "root-bytes")
                        digest = hashlib.sha256()
                        left = info.st_size
                        while left:
                            chunk = os.read(fd, min(left, 65536))
                            require(chunk, "root-short-read")
                            left -= len(chunk)
                            digest.update(chunk)
                        require(not os.read(fd, 1), "root-growth")
                        entries[name] = (info.st_mode, digest.hexdigest())
                finally:
                    os.close(fd)

    fd = os.open(root, flags | os.O_DIRECTORY)
    try:
        visit(fd, "", 0)
    finally:
        os.close(fd)
    return entries


def layout(files):
    """Structure and multiplicity for one build; names may be root-specific."""
    children = {"": []}
    for path, (mode, digest) in files.items():
        children[path.rpartition("/")[0]].append((mode, path))
        if digest is None:
            children[path] = []

    def shape(path):
        return tuple(sorted((mode, shape(key) if key in children else ())
                            for mode, key in children[path]))

    return shape("")
