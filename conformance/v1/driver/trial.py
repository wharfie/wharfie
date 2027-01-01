"""Driver-owned staging, operator calls and stable three-view checkpoints."""
from contextlib import contextmanager
import os
from pathlib import Path
import shutil
import tempfile
import time

from contract import (HERE, IDs, MANIFEST, MIB, SCHEDULES, WATCHDOG, canonical, decoded,
                      integer, measured, read, require, same, schedule, sha)
from oracle import History, current, document, public
from processes import Command, Observer, SETTING, until, wall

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
                failure.replay = dict(case=case, trial=trial, seed=1, actions=t.actions.copy(),
                                      order=t.log.copy())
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
        self.case, self.trial = case, trial
        self.log = []
        self.archive = []  # exact private calls; only `log` is exported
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
        header, data = proc.hit(end or until(), clock)
        key = header["hit"]
        self.note(key["boundary"], occurrence=key["occurrence"], epoch=key["epoch"],
                  clock=header["nowUnixMs"])
        return header, data

    def command(self, op, *, epoch=None, path=None, argv=None, overrides=None, **kwargs):
        if argv is None:
            tokens = dict(N=self.ids.name, P=str(path if path is not None else self.path), E=str(epoch))
            argv = [tokens.get(arg, arg) for arg in MANIFEST["commands"][op]]
        env = {**self.env, SETTING: str(self.witness), "OPERATOR_SENTINEL": SENTINEL}
        for k, v in (overrides or {}).items():
            if v is None:
                env.pop(k, None)
            else:
                env[k] = v
        return Command(self.observer, [self.stage / "engine", *argv], env,
                       limit=64*MIB+1 if op == "output" else 65537, **kwargs)

    def read_public(self, cmd, raw, output=False):
        secrets = [SENTINEL, "alpha\n", "bravo\n", *self.history.fences]
        if output:
            secrets.remove(SENTINEL)  # expected only as part of the exact application path
        value = public(raw, secrets)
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
            self.history.authority(self.snapshot(), self.authority)
        cmd = self.command(op, **kwargs)
        reply = self.finish(cmd, expected=expected, error=error, end=end, output=op == "output")
        if bracket:
            self.history.authority(self.snapshot(), self.authority)
        if op == "start":
            self.mapper_count += 1
            require(len(self.observer.mappers) == self.mapper_count, "map-once")
            mapper = self.observer.mappers[-1]
            require(mapper.argv[1:] == cmd.argv[cmd.argv.index("--")+1:], "mapper")
            self.observer.stopped(mapper, 2 if error == "MAPPER" else 0)
            require(not mapper.scratch.exists(), "mapper-cleanup")
        return reply

    def snapshot(self, env=None):
        cmd = Command(self.observer, [self.build.reader], env or self.env, limit=16*MIB)
        status, raw, err = cmd.finish(cmd.begin + WATCHDOG)
        require(status == 0 and not err, "reader")
        return decoded(raw)

    def check(self, authority=None, history=(), epochs=(), indices=(), *, held=False,
              killed=False, snapshot=None):
        snap = self.snapshot() if snapshot is None else snapshot
        self.history.check(snap, authority, history, epochs)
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

    def stable(self, **kwargs):
        if self.history.current["status"] == "UNCERTAIN" and not kwargs.get("held"):
            kwargs["killed"] = True
        starts = [e["stepIndex"] for e in self.history.prefix if e["type"] == "STARTED"]
        return self.check(self.authority, [e["type"] for e in self.history.prefix],
                          self.history.epochs, starts, **kwargs)

    def acquire(self, *, takeover=False, cuts=(), clock=None, offer=(), audit=None):
        op = "takeover" if takeover else "worker"
        worker = self.command(op, epoch=self.epoch, cuts=cuts, clock=clock, offer=offer, audit=audit)
        return self.receipt(worker, op)

    def receipt(self, worker, op):
        self.observer.wait(lambda: b"\n" in worker.out or worker.out_end, worker.begin+WATCHDOG)
        worker.ack = time.monotonic()
        worker.receipt_ms = wall()
        require(worker.proc.returncode is None, "acquisition-alive")
        self.epoch += 1
        self.authority = auth(self.epoch)
        line = bytes(worker.out)
        same(self.read_public(worker, line), document("worker", epoch=self.epoch), "worker-epoch")
        worker.line = line
        self.history.authority(self.snapshot(), self.authority)
        self.mark(op, epoch=self.epoch, bracket=[worker.unix_ms, worker.receipt_ms])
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

    def drain(self, worker):
        same(self.call("drain", epoch=self.epoch), document("drain", epoch=self.epoch), "drain")
        self.stop(worker, 0)
        self.authority = auth(self.epoch, "IDLE")
        self.stable()
        require(not self.observer.live, "surviving-process")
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

    def progress(self, target, end, *, after_fire=False):
        allowed = {"WAITING": [("READY", 0), ("CLAIMED", 0), ("STARTED", 0)],
                   "COMPLETED": [("WAITING", 1), ("READY", 2), ("CLAIMED", 2), ("STARTED", 2)],
                   "UNCERTAIN": ([("READY", 0), ("CLAIMED", 0), ("STARTED", 0)]
                                 if self.history.current["status"] == "READY" else
                                 [("STARTED", 2 if self.history.timer else 0)]),
                   "FAILED": [("READY", 0), ("CLAIMED", 0), ("STARTED", 0)]}[target]
        last = -1
        while True:
            result = self.call("inspect", end=end)
            status = result["current"]["status"]
            if status == target:
                return result
            require(not (after_fire and status == "WAITING"), "committed-fire")
            rank = next((n for n, pair in enumerate(allowed) if status == pair[0]), None)
            require(rank is not None and rank >= last, "poll-projection")
            last = rank
            timer = None
            if status == "WAITING":
                timer = self.history.inspect(self.authority)["timer"]
                same(result["timer"], timer, "original-due")
            same(result, document("inspect", scope=self.ids.scope, authority=self.authority,
                                  current=current(*allowed[rank]), timer=timer), "inspect-progress")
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
    """Private comparison, including unreferenced files. Never follow a link."""
    entries = {}
    for path in root.rglob("*"):
        require(not path.is_symlink() and (path.is_file() or path.is_dir()), "root-membership")
        entries[str(path.relative_to(root))] = (path.stat().st_mode, None if path.is_dir()
                                               else sha(path.read_bytes()))
    return entries
