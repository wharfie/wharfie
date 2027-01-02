#!/usr/bin/python3 -I
"""Synthetic command peer for testing the judge, never imported by it.

One tiny specific script, not a library for either engine. Snapshot facts
and projections are saved at each transition. The reader only copies them.
"""
import base64
from contextlib import contextmanager, suppress
import ctypes
from decimal import Decimal
import fcntl
import hashlib
import json
import os
from pathlib import Path
import secrets
import select
import signal
import socket
import subprocess as sp
import sys
import tempfile
import threading
import time

FAULT = "none"
COMBINE = False
root = Path(os.environ["WHARFIE_DATA_ROOT"])
descriptor = Path(os.environ["WHARFIE_PORTABLE_DESCRIPTOR"])
handler = str(descriptor.with_name("handler"))


def pairs(entries):
    obj = dict(entries)
    if len(obj) != len(entries):
        raise ValueError()
    return obj


def decimal(text):
    value = float(text)
    if (value == 0 and text.startswith("-") or abs(value) > 9007199254740991
            or Decimal(text) != Decimal(str(value))):
        raise ValueError()
    return int(value) if value.is_integer() else value


def depth(value):
    if isinstance(value, (list, dict)):
        children = value.values() if isinstance(value, dict) else value
        return 1 + max((depth(c) for c in children), default=0)
    return 0


def codec_peer():
    """Exercise private framing before resolving even a valid stage."""
    def render(value):
        if isinstance(value, dict):
            def order(s):
                if s.isascii() and s.isdigit() and len(s) < 11 and str(int(s)) == s and int(s) < 2**32-1:
                    return (0, int(s))
                return (1, s.encode("utf-16-be"))
            return "{" + ",".join(render(k)+":"+render(value[k]) for k in sorted(value, key=order)) + "}"
        if isinstance(value, list):
            return "[" + ",".join(map(render, value)) + "]"
        if isinstance(value, float):
            shortest = Decimal(str(value))
            return format(shortest, "f") if abs(value) >= 1e-6 else str(value).replace("e-0", "e-")
        return json.dumps(value, ensure_ascii=False, allow_nan=False)

    if FAULT == "skip-input":
        sys.exit(2)
    source = sys.stdin.buffer
    prefix = source.read(4)
    length = int.from_bytes(prefix)
    if len(prefix) != 4 or not 1 <= length <= 1048576:
        sys.exit(2)
    raw = source.read(length if FAULT == "skip-eof" else length+1)
    if len(raw) != length:
        sys.exit(2)
    try:
        obj = json.loads(raw.decode(), object_pairs_hook=pairs, parse_float=decimal, parse_int=decimal)
        if depth(obj) > 128:
            sys.exit(2)
        data = render(obj).encode()
    except ValueError:
        sys.exit(2)
    if sys.argv[1] == "canonical":
        if FAULT == "echo-raw":
            data = raw
        sys.stdout.buffer.write(len(data).to_bytes(4) + data)


if Path(sys.argv[0]).name == "probe" and sys.argv[1:] in (["canonical"], ["decode"]):
    codec_peer()
    sys.exit(0)


def reject_untrusted():
    raw = descriptor.read_bytes()
    if FAULT == "premature-store":
        root.exists()
    if hashlib.sha256(raw).hexdigest() != os.environ["WHARFIE_PORTABLE_DESCRIPTOR_SHA256"]:
        sys.exit(integrity())
    try:
        doc = json.loads(raw.decode(), object_pairs_hook=pairs, parse_float=decimal, parse_int=decimal)
        json.dumps(doc, ensure_ascii=False).encode()
        contract = doc["contract"]
        plan = contract["workflows"]["check"]["steps"]
        caps = contract["capabilities"]
        supported = ["linear", "timer", "unsafe-activity"]
        if (doc["descriptorVersion"] != 1 or "workloads" in contract
                or not contract["profile"]
                or len(set(contract["capabilities"])) != len(contract["capabilities"])
                or contract["activities"] != sorted(contract["activities"])
                or (set(caps) <= set(supported) and caps != supported)
                or any(contract[k] != 1 for k in ["operatorVersion", "processVersion", "protocolVersion"])
                or contract["interpreterPrefix"] or contract["roles"]["mapper"] != "handler"
                or not 1 <= len(plan) <= 64 or len({s["id"] for s in plan}) != len(plan)
                or any(s.get("delayMs", 1) < 1 for s in plan)
                or any(s.get("activity", "capture") not in contract["activities"] for s in plan)):
            raise ValueError()
        seen = set()
        for step in plan:
            source = step.get("input", {})
            if ("step" in source and source["step"] not in seen) or depth(source.get("value")) > 64:
                raise ValueError()
            seen.add(step["id"])
        for name, path in (("engine", descriptor.with_name("engine")), ("handler", Path(handler))):
            locked = doc["payloads"][name]
            if len(locked["sha256"]) != 64:
                raise ValueError()
            data = path.read_bytes()
            if locked != dict(bytes=len(data), sha256=hashlib.sha256(data).hexdigest()):
                sys.exit(integrity())
    except (TypeError, ValueError, KeyError):
        print("DESCRIPTOR", file=sys.stderr)
        sys.exit(2)
    if contract["capabilities"] != ["linear", "timer", "unsafe-activity"] or contract["profile"] != "m1.timer.v1":
        print("UNSUPPORTED", file=sys.stderr)
        sys.exit(5)
    return doc


def integrity():
    print("INTEGRITY", file=sys.stderr)
    return 6


def fail(code, reason):
    print(reason, file=sys.stderr)
    sys.exit(code)


def check_usage(args):
    if args[0] == "output" and args[3:] != ["--confirm-sensitive-output", "--json"]:
        if FAULT == "premature-resolution":
            descriptor.exists()
        if FAULT == "relative-resolution":
            os.chdir(descriptor.parent)
            Path(descriptor.name).exists()
        if FAULT == "dirfd-resolution":
            directory = os.open(descriptor.parent, os.O_DIRECTORY)
            os.stat(descriptor.name, dir_fd=directory)
        if FAULT == "chdir-root":
            os.chdir(root)
        fail(2, "CONSENT")
    if args[0] == "start":
        if len(args) < 6 or args[:3] != ["start", "check", "--name"] or args[4:6] != ["--json", "--"]:
            fail(2, "USAGE")
    elif args[0] == "worker":
        if (args[1:3] != ["--slots", "1"] or args[-1] != "--json"
                or not (len(args) == 4 or len(args) == 6 and args[3] == "--takeover"
                        and args[4].isdigit() and not args[4].startswith("0"))):
            fail(2, "USAGE")
    elif args[0] == "inspect" and (len(args) != 4 or args[1] != "--name" or args[3] != "--json"):
        fail(2, "USAGE")
    elif args[0] == "drain" and (len(args) != 4 or args[2].startswith("0")):
        fail(2, "USAGE")


if sys.argv[1:2] == ["wharfie"]:
    check_usage(sys.argv[2:])

spec = reject_untrusted()
definition = spec["contract"]["workflows"]["check"]
setting = "WHARFIE_SETTING_WITNESS"
steps = ("capture", "wait", "verify")
caller = {"metadata": {}}
control = None
clock = None
cuts = []
capture_key = None
decisions = []


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def pack(value):
    body = encode(value)
    return len(body).to_bytes(4) + body


def unpack(stream, maximum=1048576):
    header = stream.read(4)
    n = int.from_bytes(header)
    if len(header) != 4 or not 1 <= n <= maximum:
        raise ValueError()
    body = stream.read(n)
    if len(body) != n:
        raise ValueError()
    return json.loads(body)


def observe():
    return clock if clock is not None else time.time_ns() // 1000000


def arm():
    global clock, cuts, control
    if FAULT in ("ignore-arm", "slow-cleanup", "release-copy", "release-reused-fence"):
        return
    if "WHARFIE_TEST_CONTROL_FD" in os.environ:
        channel = socket.socket(fileno=int(os.environ.pop("WHARFIE_TEST_CONTROL_FD")))
        if FAULT in ("consume-arm", "peek-arm", "poll-arm", "wide-peek-arm"):
            with channel.dup() as alias:
                if FAULT == "poll-arm":
                    poll = select.poll()
                    poll.register(alias, select.POLLIN)
                    poll.poll(0)
                elif FAULT == "wide-peek-arm":
                    # recvfrom reads a 32-bit fd. Leave the register's upper half set.
                    spot = ctypes.create_string_buffer(1)
                    peek = (45, 1 << 32 | alias.fileno(), ctypes.addressof(spot), 1,
                            socket.MSG_PEEK, 0, 0)
                    if ctypes.CDLL(None).syscall(*map(ctypes.c_long, peek)) != 1:
                        sys.exit(1)
                else:
                    alias.recv(1, socket.MSG_PEEK if FAULT == "peek-arm" else 0)
            return
        channel.settimeout(10)
        control = channel.makefile("rwb")
        config = unpack(control, 65536)
        clock, cuts = config["clockUnixMs"], config["cuts"]


def barrier(name, run, epoch, attempt=None, raw=b"", poll=None, *, after_prefix=None):
    global clock, capture_key
    if not cuts or cuts[0]["boundary"] != name:
        return
    key = dict(case=cuts.pop(0)["case"], boundary=name, occurrence=1,
               runId=run["scope"]["runId"], epoch=epoch, attemptId=attempt)
    if FAULT == "wrong-cut":
        key["occurrence"] += 1
    hit = dict(hit=key, nowUnixMs=observe(), bytes=len(raw))
    if raw:
        hit["sha256"] = sha(raw)
        capture_key = key
    if name == "wait-committed" and capture_key:
        hit["cleaned"] = capture_key
    if poll is not None and key["case"].startswith("timer-replay-"):
        hit["pass"] = poll
        hit.update(timerId=run["timer"]["timerId"], head=4, decisions=decisions,
                   nowUnixMs=decisions[-1][0])
    packet = pack(hit) + raw
    if after_prefix:
        control.write(packet[:1])
        control.flush()
        after_prefix()
        packet = packet[1:]
    control.write(packet)
    control.flush()
    release = unpack(control, 65536)
    if raw and release["release"] != key:
        sys.exit(1)
    clock = release["clockUnixMs"]
    return release.get("inject")


def typed(prefix, domain, **args):
    data = b"wharfie:" + domain.encode() + b"\0" + encode(args)
    return prefix + "_" + base64.urlsafe_b64encode(hashlib.sha256(data).digest()).decode()[:-1]


def workflow(tag, domain, **args):
    return typed("wf" + tag, "workflow-" + domain + ":v1", **args)


revision = typed("wrv1", "portable-revision:v1", kind="portableRevision", schemaVersion=1,
                 descriptorVersion=1, engine=spec["engine"], inputs=spec["inputs"],
                 contract=spec["contract"])
plan = workflow("p", "plan", kind="workflowPlan", schemaVersion=1, appId="steady-file",
                revisionId=revision, definition=definition, workflowId="check")


def step(index):
    return dict(stepIndex=index, stepId=steps[index])


def activation(run, index):
    return dict(planId=plan, runId=run["scope"]["runId"], **step(index))


def continuation(run, index):
    return workflow("c", "continuation", **activation(run, index))


def emit(kind, **fields):
    sys.stdout.buffer.write(encode(dict(kind="wharfie.portable." + kind,
                                        schemaVersion=1, **fields)) + b"\n")
    sys.stdout.flush()


def binding():
    return dict(appId=spec["contract"]["appId"], revisionId=revision,
                engine=spec["engine"], schema="peer-1")


def load():
    names = {p.name for p in root.iterdir()}
    if not names:
        return dict(observationVersion=1, store=None, authority=None, runs=[], work=[], holds=[])
    path = root / "peer"
    if "peer" not in names or path.is_symlink() or not path.is_file():
        fail(5, "WRONG_STORE")
    try:
        db = json.loads(path.read_bytes(), object_pairs_hook=pairs)
        if FAULT == "stored-effect":
            db.pop("undisclosed", None)
    except ValueError:
        fail(5, "WRONG_STORE")
    if (not isinstance(db, dict) or db.get("store") != binding() or db.get("observationVersion") != 1
            or set(db) != {"observationVersion", "store", "authority", "runs", "work", "holds"}):
        fail(5, "WRONG_STORE")
    runs = db["runs"]
    if (not isinstance(runs, list) or len(runs) > 1
            or (runs and (not isinstance(runs[0], dict) or not isinstance(runs[0].get("attempts"), list)))
            or (not runs and (db["authority"] is not None or db["work"] != [] or db["holds"] != []))):
        fail(5, "WRONG_STORE")
    # This membership check covers publication and offline READY. A live
    # guard can have additional private files, including transient ones.
    if not runs or not runs[0]["attempts"]:
        allowed = {"peer", "next"}
        if FAULT == "always-second-store":
            allowed.add("unexpected")
        if names - allowed:
            fail(5, "WRONG_STORE")
    return db


@contextmanager
def initialization():
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        if not os.path.samestat(os.fstat(fd), root.lstat()):
            fail(5, "WRONG_STORE")
        yield
    finally:
        os.close(fd)


def save(raw, temporary):
    with temporary.open("xb") as output:
        # Keep the successor inode locked through directory sync too.
        fcntl.flock(output, fcntl.LOCK_EX)
        output.write(raw)
        output.flush()
        os.fsync(output.fileno())
        os.replace(temporary, root / "peer")
        directory = os.open(root, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)


@contextmanager
def writer():
    # Commits rename a whole image. A waiter can wake on the old inode;
    # only the writer holding the currently named image may decide.
    path = root / "peer"
    while True:
        with path.open("rb") as locked:
            fcntl.flock(locked, fcntl.LOCK_EX)
            if not os.path.samestat(os.fstat(locked.fileno()), path.lstat()):
                continue
            data = load()
            before = encode(data)
            yield data
            after = encode(data)
            if after != before:
                fresh = FAULT == "unique-transactions" and data["runs"][0]["head"] == 4
                save(after, root / (secrets.token_hex(12) if fresh else "next"))
            return


@contextmanager
def handed_off():
    """Leave a complete decision for the guard to publish after its grant."""
    data = load()
    yield data
    (root / "pending").write_bytes(encode(data))


def admission_barrier(name, run):
    if FAULT == "locked-" + name:
        with initialization():
            barrier(name, run, 1)
    else:
        barrier(name, run, 1)


def append(db, index, kind, body, at=None, merge=False):
    run = db["runs"][0]
    tx = run["events"][-1]["transaction"] if run["events"] else 0
    run["head"] += 1
    run["events"].append(dict(type=kind, body=body, sequence=run["head"],
                              transaction=tx if merge else tx+1, **step(index),
                              observedAtUnixMs=at if at is not None else observe(),
                              epoch=db["authority"]["epoch"]))


def cursor(db, index, status):
    run = db["runs"][0]
    cont = continuation(run, index)
    invocation = None if index == 1 else run["invocations"][-1]["status"]
    state = {"COMPLETED": "COMPLETED", "FAILED": "FAILED", "UNCERTAIN": "BLOCKED"}.get(status, "RUNNING")
    if status == "FAILED":
        disposition = run["events"][-1]["body"]["type"].replace("-", "_").upper()
    else:
        disposition = {"WAITING": "TIMER_WAITING", "COMPLETED": "COMPLETED"}.get(
            status, "ACTIVITY_" + str(invocation))
    run["cursor"] = dict(continuationId=cont, disposition=disposition, current=dict(
        status=status, runStatus=state, invocationStatus=invocation, **step(index)))
    db["work"] = []
    if state == "RUNNING":
        due = None
        if status == "WAITING":
            kind, target = "TIMER", run["timer"]["timerId"]
            due = run["timer"]["dueAtUnixMs"]
        elif status == "READY":
            kind, target = "ACTIVITY", run["invocations"][-1]["invocationId"]
        else:
            kind, target = "RECOVERY", run["attempts"][-1]["attemptId"]
        db["work"].append(dict(runId=run["scope"]["runId"], revisionId=revision,
                               head=run["head"], continuationId=cont, kind=kind,
                               targetId=target, dueAtUnixMs=due))


def ready(db, i, value):
    run = db["runs"][0]
    inv = workflow("i", "invocation", activityId=steps[i], runId=run["scope"]["runId"],
                   continuationId=continuation(run, i), **step(i))
    run["invocations"].append(dict(invocationId=inv, activityId=steps[i], stepId=steps[i],
                                   input=value, status="RUNNABLE", generation=0))
    cursor(db, i, "READY")


def orphan_mapper(args, options):
    # Leave the real mapper to the judge. Still collect its exact reply
    # (or kill it at expiry), wait for disappearance and clean the scratch.
    reader, writer = os.pipe()
    announced, report = os.pipe()
    parent = os.fork()
    if parent == 0:
        child = sp.Popen(args, stdout=writer, **options)
        os.write(report, str(child.pid).encode())
        os._exit(0)
    os.close(writer)
    os.close(report)
    os.waitpid(parent, 0)
    with os.fdopen(announced, "rb") as source:
        pid = int(source.read())
    if FAULT == "orphan-timeout":
        time.sleep(5)
        os.killpg(pid, signal.SIGKILL)
    with os.fdopen(reader, "rb") as source:
        reply = source.read()
    while Path(f"/proc/{pid}").exists():
        time.sleep(.001)
    if not reply:
        fail(2, "MAPPER")
    return json.loads(reply[4:])["input"]


def premature_cleanup(cwd, child):
    # Let the ptracer collect the exit, but leave a waitable zombie.
    os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOWAIT)
    moved = Path(cwd).rename(root.parent / "moved")
    Path(cwd).mkdir(0o700)  # ordinary cleanup will remove the replacement
    if FAULT != "retained-scratch":
        parent = os.open(moved.parent, os.O_DIRECTORY)
        try:
            os.rmdir(moved.name, dir_fd=parent)
        finally:
            os.close(parent)


def map_input(suffix):
    local = FAULT in ("mapper-before-reap", "mapper-cleanup-link")
    with tempfile.TemporaryDirectory(dir=root.parent if local else None) as cwd:
        args = [handler, *suffix]
        options = dict(cwd=cwd, env={"WHARFIE_NATIVE_MODE": "mapper"},
                       start_new_session=True, stdin=sp.DEVNULL, stderr=sp.DEVNULL)
        if suffix == [str(root.parent / "input")]:
            if FAULT in ("orphan-mapper", "orphan-timeout"):
                return orphan_mapper(args, options)
            if FAULT == "slow-mapper-setup":
                options["preexec_fn"] = lambda: time.sleep(.75)
        with sp.Popen(args, stdout=sp.PIPE, **options) as child:
            if FAULT == "mapper-before-reap":
                premature_cleanup(cwd, child)
            if FAULT == "mapper-cleanup-link":
                value = read_mapper(child)
                alias = root.parent / "alias"
                alias.symlink_to(root.parent)
                (alias / Path(cwd).name).rmdir()
                Path(cwd).mkdir(0o700)
                return value
            return read_mapper(child)


def read_mapper(child):
    limit = {"early-timeout": .5, "late-timeout": 6.1, "late-signal": 5.75}.get(FAULT, 5)
    try:
        reply, _ = child.communicate(timeout=limit)
    except sp.TimeoutExpired:
        if FAULT == "refuse-before-reap":
            print("MAPPER", file=sys.stderr, flush=True)
        if FAULT == "mapper-term-cleanup":
            os.killpg(child.pid, signal.SIGTERM)
            os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOWAIT)
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        else:
            child.kill()
        child.wait()
        if FAULT == "refuse-before-reap":
            sys.exit(2)
        fail(2, "MAPPER")
    if child.returncode or len(reply) != 4 + int.from_bytes(reply[:4]):
        fail(2, "MAPPER")
    try:
        return json.loads(reply[4:])["input"]
    except ValueError:
        fail(2, "MAPPER")


def start(args):
    # Refuse existing foreign stores before mapping. The preflight-lock
    # control also takes a directory lock for that read-only check.
    if FAULT == "preflight-lock":
        with initialization():
            missing = load()["store"] is None
    else:
        missing = load()["store"] is None
    suffix = args[args.index("--")+1:]
    if FAULT == "mapper-owner":
        # Two correct argv and replies in aggregate, but P runs both.
        q = str(root.parent / "other")
        if suffix == [q]:
            value = dict(path=q)
        else:
            value = map_input(suffix)
            map_input([q])
    else:
        value = map_input(suffix)
    name = args[args.index("--name")+1]
    rid = workflow("r", "run", appId="steady-file", idempotencyKey=name)
    scope = dict(appId="steady-file", revisionId=revision, runId=rid)
    barrier("peer-mapped", dict(scope=scope), None)
    if missing:
        with initialization():
            db = load()
            if db["store"] is None:
                if FAULT != "late-boundary":
                    barrier("root-before-publication", dict(scope=scope), None)
                db["store"] = binding()
                # Publish one complete binding. A concurrent preflight can
                # see absence or a complete image, never the staging file.
                with tempfile.TemporaryDirectory(dir=root.parent) as staging:
                    save(encode(db), Path(staging) / "next")
                if FAULT == "late-boundary":
                    barrier("root-before-publication", dict(scope=scope), None)
                if FAULT == "always-second-store" or (
                        FAULT == "second-store" and cuts and cuts[0]["boundary"] == "root-published"):
                    (root / "unexpected").write_bytes((root / "peer").read_bytes())
                barrier("root-published", dict(scope=scope), None)
    with writer() as db:
        replay = bool(db["runs"])
        if replay:
            run = db["runs"][0]
            if run["receipt"]["input"] != value or FAULT == "mixed-admission":
                fail(4, "CONFLICT")
        else:
            if FAULT == "mixed-admission":
                # Commit the other caller's complete decision. Only the
                # association of P's creation reply with it is wrong.
                value = dict(path=str(root.parent / "other"))
            db["authority"] = dict(epoch=1, state="IDLE", sessionDigest=None)
            admission = dict(input=value, name=name, workflowId="check", caller=caller)
            run = dict(scope=scope,
                       definition=definition, planId=plan, receipt=dict(
                           **admission, admissionEpoch=1, admissionSessionDigest=sha(secrets.token_bytes(32))),
                       head=0, events=[], invocations=[], attempts=[], outputs=[], timer=None)
            db["runs"].append(run)
            append(db, 0, "ADMITTED", dict(**admission, planId=plan))
            ready(db, 0, value)
            admission_barrier("admission-before-commit", run)
    admission_barrier("admission-committed", run)
    if replay and run["head"] == 8 and FAULT == "replay-file":
        (root / "stray").write_bytes(b"replay")
    emit("start", name=name, workflowId="check", scope=run["scope"],
         replayed=False if FAULT == "forged-replay" else replay,
         current=run["cursor"]["current"])


def show(args):
    if args[0] == "output" and args[3:] != ["--confirm-sensitive-output", "--json"]:
        fail(2, "CONSENT")
    db = load()
    if not db["runs"]:
        fail(3, "NOT_FOUND")
    run = db["runs"][0]
    check_links(run)
    current = run["cursor"]["current"]
    if args[0] == "inspect":
        if FAULT == "old-public" and current["status"] == "STARTED":
            current = dict(current, status="READY", invocationStatus="RUNNABLE")
        timer = None
        if current["status"] == "WAITING":
            timer = {k: run["timer"][k] for k in ("timerId", "dueAtUnixMs")}
        extra = {}
        if FAULT == "leaked-fence" and run["attempts"]:
            extra["fence"] = json.loads((root / "start").read_bytes())["fencingToken"]
        authority = {key: db["authority"][key] for key in ("epoch", "state")}
        emit("inspect", scope=run["scope"], current=current, authority=authority,
             timer=timer, **extra)
    else:
        terminal = None
        if current["status"] == "COMPLETED":
            result = run["outputs"][-1]["value"]
            if FAULT == "same-wrong-answer":
                result["current"] = result["original"]
            terminal = dict(type="completed", result=result)
        elif current["status"] == "FAILED":
            failure = run["events"][-1]["body"]
            terminal = dict(type=failure["type"], error=failure["error"])
        emit("output", scope=run["scope"], authority="none", authoritative=False,
             disclosure="application-sensitive-unredacted", integrity={"verified": True},
             snapshot=dict(runKind="workflow", status=current["runStatus"], lastSequence=run["head"]),
             outputs=run["outputs"], terminal=terminal)


FILE_INPUT = ("file-input", "file-repair", "file-repair-before-exec", "file-overwrite",
              "file-repair-path", "file-open-writer", "file-late-write", "file-prefix")
# Queue the whole input before creating the child, by a write or unseen.
PIPE_INPUT = ("pipe-prefilled", "pipe-precopied")
# Like Rust, write the same receipt either way and confirm it with a seal.
SEALED = ("socket-seal", "socket-seal-read", "socket-seal-preadv2", "socket-seal-fork",
          "socket-receipt-read", "socket-early-withhold", "socket-leaked-end")
SOCKET_LAUNCH = ("socket-launch", "socket-plain", "socket-staged", "socket-early", "socket-wrong-attempt",
                 "socket-no-grant", "socket-no-ready", "socket-before-ack", "socket-partial",
                 "socket-duplicate", "socket-stale-clock", "socket-future-clock",
                 "socket-stage-input", "socket-stage-fence", "socket-stage-caller", "socket-stage-run",
                 "socket-early-spawn-ack", "socket-late-spawn-ack",
                 "socket-late-header-ack", "socket-no-header-ack",
                 "socket-early-permission", "socket-no-permission", "socket-second-permission",
                 "socket-early-delivery", "socket-early-watchdog", "socket-paused-grant",
                 *SEALED, *FILE_INPUT, *PIPE_INPUT)
BLOOD_LAUNCH = ("blood-plain", "blood-observed", "blood-early", "blood-before-ack",
                "blood-wrong-attempt", "blood-skip-start", "blood-swap-start", "blood-no-grant",
                "blood-unsealed", "blood-duplicate", "blood-short", "blood-stale-clock",
                "blood-wrong-gate", "blood-bad-ready", "blood-bad-delivery", "blood-late-proof",
                "blood-stage-input", "blood-stage-fence", "blood-stage-shadow", "blood-probe-changed")
EARLY_LAUNCH = ("queued-early", "queued-before-ack", "socket-early", "blood-early")


def pipe_read(fd, count):
    if not select.select([fd], [], [], 10)[0]:
        sys.exit(1)
    return os.read(fd, count)


def blood_guard():
    # Re-exec with the same reserved start, control and proof slots as
    # Blood. Keep the worker ends at their actual, possibly different fds.
    start = os.memfd_create("start", os.MFD_ALLOW_SEALING | os.MFD_CLOEXEC)
    reader, writer = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)
    proof, ready = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)

    def bootstrap():
        copies = [fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, 11) for fd in (start, reader, ready)]
        for slot, fd in enumerate(copies, 7):
            os.dup2(fd, slot)
        os.closerange(3, 7)
        os.closerange(10, os.sysconf("SC_OPEN_MAX"))

    proc = sp.Popen(["wharfie:activity-guard", "-I", sys.argv[0], "guard"], executable=sys.executable,
                    stdin=sp.DEVNULL, stdout=sp.DEVNULL, stderr=sp.DEVNULL, start_new_session=True,
                    close_fds=False, preexec_fn=bootstrap)
    os.close(reader)
    os.close(ready)
    if pipe_read(proof, 1) != b"R":
        sys.exit(1)
    return proc, os.fdopen(writer, "wb", buffering=0), start, proof


def bind_blood(fd, body):
    os.write(fd, pack(body))
    flags = fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_GROW | fcntl.F_SEAL_WRITE
    fcntl.fcntl(fd, fcntl.F_ADD_SEALS, flags)


def blood_probe():
    # Standalone library consumers receive one fixture on stdin, with no
    # operator, database or STARTED event to substitute for the fixture.
    body = json.loads(sys.stdin.buffer.read(1048577))
    os.write(1, b"ready\n")
    proc, pipe, sealed, proof = blood_guard()
    if FAULT == "blood-probe-changed":
        body["fencingToken"] = "changed"
    bind_blood(sealed, body)
    fcntl.fcntl(sealed, fcntl.F_ADD_SEALS, fcntl.F_SEAL_SEAL)
    pipe.write(time.monotonic_ns().to_bytes(8))
    pipe.close()
    os.close(sealed)
    os.close(proof)
    sys.exit(proc.wait(timeout=66))


def guard():
    # No dispatcher or commit authority. Prepare before claim. The socket
    # variant independently implements the resident's full duplex exchange.
    if FAULT != "orphan-helper" and ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) != 0:
        sys.exit(1)
    stream = sys.stdin.buffer
    duplex = FAULT in SOCKET_LAUNCH
    blood = FAULT in BLOOD_LAUNCH

    def ack(pipe_byte):
        if duplex:
            if os.write(0, b"\x01") != 1:
                sys.exit(1)
        else:
            sys.stdout.buffer.write(pipe_byte)
            sys.stdout.flush()

    def collect():
        if FAULT != "orphan-helper":
            try:
                while True:
                    os.waitpid(-child.pid, 0)
            except ChildProcessError:
                pass
    move_scratch = FAULT in ("activity-before-reap", "retained-scratch")
    with tempfile.TemporaryDirectory(dir=root.parent if move_scratch else None) as cwd:
        released = None
        if blood:
            os.write(9, b"X" if FAULT == "blood-bad-ready" else b"R")
            size = 8 if FAULT in ("blood-plain", "blood-probe-changed") else 9
            token = pipe_read(8, size)
            if not token and FAULT != "blood-no-grant":
                return
            if FAULT == "blood-duplicate":
                pipe_read(8, size)
            released = time.monotonic()  # both engines exercise a full minute from receipt
            gate = token[8] if len(token) == 9 else 0
            if FAULT in ("blood-skip-start", "blood-no-grant"):
                request = pack(json.loads((root/"start").read_bytes()))
            else:
                if FAULT == "blood-swap-start":
                    # Identical content and seals, but on a replacement inode.
                    other = os.memfd_create("start", os.MFD_ALLOW_SEALING)
                    bind_blood(other, json.loads((root/"start").read_bytes()))
                    fcntl.fcntl(other, fcntl.F_ADD_SEALS, fcntl.F_SEAL_SEAL)
                    os.dup2(other, 7)
                    os.close(other)
                os.lseek(7, 0, os.SEEK_SET)
                request = os.read(7, 1048580)
                if os.read(7, 1):
                    sys.exit(1)
            os.close(7)
        elif duplex:
            if int.from_bytes(stream.read(8)) <= time.monotonic_ns():
                sys.exit(1)
            ack(None)
            if stream.read(1) != b"\x01":
                return
            ack(None)
            names = pack(["wharfie-scratch", "unclaimed-transcript"])
            os.write(0, names[:4])
            os.write(0, names[4:])
            for _ in range(2):
                if stream.read(1) != b"\x01":
                    return
                ack(None)
            staged = unpack(stream)
            if staged["type"] != "start":
                sys.exit(1)
            request = pack(staged)
            if FAULT != "socket-no-ready":
                ack(None)
            if FAULT != "socket-no-grant":
                grant = stream.read(8)
                if len(grant) != 8:
                    return
                released = time.monotonic()
                if FAULT == "socket-paused-grant":
                    released = int.from_bytes(grant)/1e9  # the sender's earlier sample
        else:
            ack(b"P")
            if stream.read(1) != b"R":
                return
            if FAULT == "guard-started" and (root / "pending").exists():
                os.replace(root / "pending", root / "peer")
        if FAULT == "queued-twice" and stream.read(1) != b"R":
            sys.exit(1)
        if FAULT in EARLY_LAUNCH:
            # The decision is already irreversible. Delay creation until
            # *both* the formerly observed facts look completely correct.
            while not (root / "start").exists():
                time.sleep(.001)
        env = {"WHARFIE_NATIVE_MODE": "activity", setting: os.environ[setting]}
        if FAULT == "preconnected-effect":
            sink = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
            sink.bind(str(root / "effect.sock"))
            sender = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
            sender.connect(str(root / "effect.sock"))
            (root / "effect.sock").unlink()
        if FAULT == "local-effect":
            sender, sink = socket.socketpair()
        if FAULT == "preopened-effect":
            record = (root / "private-record").open("xb", buffering=0)

        def repair():
            with os.fdopen(os.dup(storage.fileno()), "wb", buffering=0) as alias:
                if FAULT == "file-overwrite":
                    os.pwrite(alias.fileno(), request, 0)
                else:
                    alias.write(request)
                    if FAULT == "file-repair-path":
                        os.truncate(f"/proc/self/fd/{alias.fileno()}", len(request))
                    else:
                        os.ftruncate(alias.fileno(), len(request))

        source = sp.PIPE
        storage = None
        if FAULT in FILE_INPUT:
            storage = ((root / "host").open("x+b", buffering=0)
                       if FAULT in ("file-open-writer", "file-late-write")
                       else tempfile.TemporaryFile(buffering=0))
            if FAULT != "file-prefix":
                os.writev(storage.fileno(), [request[:2], request[2:4], request[4:]])
            if FAULT == "file-repair-before-exec":
                repair()
            source = open(f"/proc/self/fd/{storage.fileno()}", "rb", buffering=0)
        if FAULT in PIPE_INPUT:
            outlet, inlet = os.pipe()
            source, storage = os.fdopen(outlet, "rb", buffering=0), os.fdopen(inlet, "wb", buffering=0)
            if FAULT == "pipe-prefilled":
                storage.write(request)
            else:
                with tempfile.TemporaryFile(buffering=0) as copy:
                    copy.write(request)
                    os.sendfile(inlet, copy.fileno(), 0, len(request))
        exercise = 1 if FAULT in ("early-watchdog", "socket-early-watchdog") else 60
        deadline = (released if released is not None else time.monotonic()) + exercise
        if FAULT == "socket-early-spawn-ack":
            ack(None)
        child = sp.Popen([handler], env=env, cwd=cwd, start_new_session=True, stdin=source,
                          stdout=sp.PIPE, stderr=sp.DEVNULL)
        if storage:
            source.close()
        if FAULT == "extra-header":
            child.stdin.write(b"\0")
            child.stdin.flush()
        if blood and gate in (1, 2):
            if gate == 2:
                child.stdin.write(request[:2])
            child.stdin.close()
            os.write(9, b"X" if FAULT == "blood-bad-delivery" else b"D")
            child.wait(timeout=60)
            return
        if not blood and FAULT != "socket-early-spawn-ack":
            ack(b"R")
        if FAULT == "socket-early-permission":
            stream.read(1)  # consume the illicit permission but hold the empty prefix
        header = b""
        for part in range(2):
            if blood or duplex:
                permit = b"\x01" if blood or part and FAULT == "socket-plain" else stream.read(1)
                piece = request[len(header):len(header)+2] if permit == b"\x01" else b""
            else:
                piece = stream.read(2)
            if len(piece) < 2:
                try:
                    child.wait(timeout=5)
                except sp.TimeoutExpired:
                    child.kill()
                    child.wait()
                return
            header += piece
            if FAULT == "late-header" and len(header) == 2:
                ack(b"H")
                stream.read(1)  # sent once the hit is under way
            if FAULT == "file-prefix":
                storage.write(piece)
            elif not storage:
                child.stdin.write(piece)
                child.stdin.flush()
            if len(header) == 2 and not blood and FAULT not in (
                    "socket-plain", "socket-no-header-ack", "late-header"):
                ack(b"H")
                if FAULT == "socket-second-permission":
                    stream.read(1)  # leave exactly two bytes visible despite the extra permission
        body = request[4:] if blood or duplex else stream.read(int.from_bytes(header))
        evidence = root / "positive.frames"
        with evidence.open("xb") as out:
            if FAULT == "split-transcript":
                os.writev(out.fileno(), [header[:2], header[2:], body])
            elif FAULT != "repair-transcript":
                out.write(header + body)
            if storage:
                if header + body != request:
                    sys.exit(1)
            else:
                child.stdin.write(body)
                if FAULT == "duplicate-start":
                    child.stdin.write(header + body)
                child.stdin.flush()
            if duplex and FAULT != "socket-plain":
                ack(None)
            if blood and gate == 3:
                os.write(9, b"D")
            try:
                try:
                    terminal = bytearray()
                    while True:
                        left = max(0, deadline-time.monotonic())
                        if not select.select([child.stdout], [], [], left)[0]:
                            raise sp.TimeoutExpired("witness", 60)
                        piece = os.read(child.stdout.fileno(), 65536)
                        if not piece:
                            break
                        if FAULT == "external-effect" and not terminal:
                            with socket.socket(socket.AF_UNIX) as external:
                                external.connect_ex(str(root / "absent-service"))
                        if FAULT in ("preconnected-effect", "local-effect") and not terminal:
                            with sender.dup() as alias:
                                os.write(alias.fileno(), b"effect-1")
                        if FAULT == "preopened-effect" and not terminal:
                            record.write(b"effect-1")
                            record.close()
                            (root / "private-record").unlink()
                        if FAULT == "taken-name" and not terminal:
                            with suppress(FileExistsError):  # creates nothing
                                (root / "start").open("xb")
                        if FAULT == "private-effect" and not terminal:
                            (root / "private-record").write_bytes(b"effect-1")
                            (root / "private-record").unlink()
                        if FAULT == "replied-effect" and not terminal:
                            # A forbidden extra host frame. Even if the leader
                            # already exited, the external reader sees it.
                            child.stdin.write(pack(dict(type="reply", effectId="effect-1")))
                            child.stdin.flush()
                        terminal.extend(piece)
                        if len(terminal) > 2*1048580:
                            sys.exit(1)
                    if move_scratch:
                        premature_cleanup(cwd, child)
                    child.wait(timeout=max(0, deadline-time.monotonic()))
                    if FAULT == "helper-before-reap":
                        # The leader has been collected. The surviving
                        # helper still owns the original cwd.
                        os.rmdir(cwd)
                        os.mkdir(cwd, 0o700)
                    if FAULT in ("file-repair", "file-repair-path", "file-overwrite"):
                        repair()
                    if FAULT in ("drained-duplicate", "drained-copy"):
                        reader = os.open(f"/proc/self/fd/{child.stdin.fileno()}", os.O_RDONLY)
                        try:
                            if FAULT == "drained-copy":
                                # Move the same bytes without a write syscall.
                                with tempfile.TemporaryFile(buffering=0) as copy:
                                    copy.write(header + body)
                                    os.sendfile(child.stdin.fileno(), copy.fileno(), 0, len(header + body))
                            else:
                                os.write(child.stdin.fileno(), header + body)
                            if os.read(reader, len(header + body)) != header + body:
                                sys.exit(1)
                        finally:
                            os.close(reader)
                except sp.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGTERM)
                    try:
                        child.wait(timeout=.1)
                    except sp.TimeoutExpired:
                        os.killpg(child.pid, signal.SIGKILL)
                        child.wait(timeout=4.9)
                    collect()
                    sys.exit(1)
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                else:
                    collect()
                    sys.exit(1)
                if FAULT == "repair-transcript":
                    out.write(bytes(len(header) + len(body) + len(terminal)))
                elif FAULT == "split-transcript":
                    os.pwritev(out.fileno(), [terminal[:4], terminal[4:]], len(header) + len(body))
                else:
                    out.write(terminal)
                out.flush()
                if FAULT == "overlap-transcript":
                    os.pwrite(out.fileno(), header, 0)
                os.fsync(out.fileno())
                if child.wait(timeout=5) != 0 or not terminal:
                    sys.exit(1)
            finally:
                (storage or child.stdin).close()
        if FAULT == "early-stale":
            time.sleep(.25)  # Keep the original supervisor visibly alive.
        if FAULT != "drop-exit":
            facts = dict(leaderExitCode=0, stdoutEnded=True, groupExited=True)
            if (gate == 3) if blood else (sys.argv[2:] == ["withhold"]):
                # The group is gone. Deny only its confirmation to settlement.
                facts.update(group=False, eligible=False)
            with (root / "positive.exit").open("xb") as receipt:
                receipt.write(encode(facts))
                receipt.flush()
                os.fsync(receipt.fileno())
        if FAULT == "early-abandon":
            with writer() as db:
                abandon(db, 0)
        if FAULT == "early-settle":
            # The owner abandons on the receipt. Outlive that commit.
            while load()["runs"][0]["attempts"][-1]["status"] != "ABANDONED":
                time.sleep(.002)
        if FAULT == "drop-evidence":
            evidence.unlink()
        if FAULT == "socket-plain" or FAULT in SEALED:
            facts = encode(dict(leaderExitCode=0, stdoutEnded=True, groupExited=True))
            with suppress(BrokenPipeError):  # the owner can already be gone
                os.write(0, hashlib.sha256(request + terminal + facts).digest())
    if FAULT == "plain-exit":
        ctypes.CDLL(None).syscall(60, 0)  # exit of the last thread, not exit_group
    if FAULT == "thread-exit":
        threading.Thread(target=os._exit, args=(0,)).start()
        time.sleep(10)


def owner(db, epoch):
    if db["authority"]["epoch"] != epoch or db["authority"]["state"] != "ACTIVE":
        fail(4, "STALE_EPOCH")
    return db["runs"][0]


def fire(db, epoch, at):
    run = owner(db, epoch)
    timer = run["timer"]
    timer["firedAtUnixMs"] = at
    value = dict(scheduledAt=timer["scheduledAtUnixMs"], dueAt=timer["dueAtUnixMs"], firedAt=at)
    append(db, 1, "TIMER_FIRED", dict(timerId=timer["timerId"], value=value), at)
    run["outputs"].append(dict(**step(1), value=value))
    ready(db, 2, run["outputs"][0]["value"])


def valid_binding(db, binding, head, expected_epoch, session):
    auth = db["authority"]
    run = db["runs"][0]
    return (auth["epoch"] == expected_epoch and auth["state"] == "ACTIVE"
            and auth["sessionDigest"] == sha(session) and run["head"] == head
            and all(run["attempts"][-1][k] == v for k, v in binding.items()))


def abandon(db, index):
    run = db["runs"][0]
    old = run["attempts"][-1]
    started = old["status"] == "STARTED"
    old["status"] = "ABANDONED"
    run["invocations"][-1]["status"] = "UNCERTAIN" if started else "RUNNABLE"
    append(db, index, "ABANDONED", dict(
        invocationId=old["invocationId"], attemptId=old["attemptId"], started=started))
    cursor(db, index, "UNCERTAIN" if started else "READY")


def perform(epoch, session, i, firing=None, poll=None):
    # `fire-claim` is the legal order with STARTED in its own transaction.
    starting = firing is not None and FAULT != "fire-claim"
    if FAULT == "no-guard":
        barrier("prepared", load()["runs"][0], epoch)
    duplex = FAULT in SOCKET_LAUNCH
    blood = FAULT in BLOOD_LAUNCH
    # Blood's guard instead reads this from its private grant.
    guard_argv = [sys.argv[0], "guard"]
    if cuts and cuts[0]["boundary"] == "withhold-exit":
        guard_argv.append("withhold")
    # These workers abandon because of the cut. Only the judge can tell
    # whether their guard had confirmed the exit to them anyway.
    unconfirmed = "withhold" in guard_argv and FAULT in (*SEALED, "ignore-withhold", "drop-exit")
    if unconfirmed:
        guard_argv.pop()
    if blood:
        guard_process, pipe, sealed, proof = blood_guard()
    elif duplex:
        sender, receiver = socket.socketpair()
        sender.sendall((time.monotonic_ns()+60_000_000_000).to_bytes(8))
        # A guard that keeps its owner's end can still send after that death.
        leaked = (sender.fileno(),) if FAULT == "socket-leaked-end" else ()
        guard_process = sp.Popen(guard_argv, stdin=receiver, stdout=sp.DEVNULL,
                                 start_new_session=True, stderr=sp.DEVNULL, pass_fds=leaked)
        receiver.close()
        pipe = sender.makefile("rwb")
        reply_fd = sender.fileno()  # kept open by the duplex file until pipe.close()
        sender.close()
    else:
        guard_process = sp.Popen(guard_argv, stdin=sp.PIPE, stdout=sp.PIPE,
                                 start_new_session=True, stderr=sp.DEVNULL)
        pipe = guard_process.stdin

    if FAULT == "idle-reader" and i == 0:
        # A runtime can park a thread on its own wake pipe for good.
        idle, _ = os.pipe()
        threading.Thread(target=os.read, args=(idle, 1), daemon=True).start()

    def send(data):
        pipe.write(data)
        pipe.flush()

    def confirm(pipe_byte):
        if duplex:
            if pipe.read(1) != b"\x01":
                sys.exit(1)
        elif guard_process.stdout.read(1) != pipe_byte:
            sys.exit(1)

    def challenge():
        send(b"\x01")
        confirm(None)

    if not blood:
        confirm(b"P")
    if duplex:
        challenge()
        if unpack(pipe, 512) != ["wharfie-scratch", "unclaimed-transcript"]:
            sys.exit(1)
    fault = None if FAULT == "early-claim" else barrier("prepared", load()["runs"][0], epoch)
    if FAULT == "switch-guard":
        pipe.close()
        guard_process.wait(timeout=5)
        guard_process = sp.Popen(guard_argv, stdin=sp.PIPE, stdout=sp.PIPE,
                                 start_new_session=True, stderr=sp.DEVNULL)
        pipe = guard_process.stdin
        if guard_process.stdout.read(1) != b"P":
            sys.exit(1)
    if fault == "IO" or sha(Path(handler).read_bytes()) != spec["payloads"]["handler"]["sha256"]:
        pipe.close()
        guard_process.wait(timeout=5)
        fail(6, fault or "INTEGRITY")
    reuse = FAULT in ("reuse-verify-fence", "release-reused-fence")
    token = "ab"*32 if reuse and i == 2 else secrets.token_hex(32)
    if FAULT == "short-fence":
        token = "e" if i else "check"  # valid, and both occur in public words
    with writer() as db:
        run = owner(db, epoch)
        if firing is not None:
            fire(db, epoch, firing)
        invocation = run["invocations"][-1]
        generation = invocation["generation"] + 1
        aid = typed("wla", "execution-ledger-attempt:v10", runId=run["scope"]["runId"],
                    invocationId=invocation["invocationId"], generation=generation)
        claim = dict(attemptId=aid, invocationId=invocation["invocationId"],
                     fenceDigest=sha(token.encode()), generation=generation)
        invocation.update(status="RUNNING", generation=generation)
        run["attempts"].append(dict(**claim, epoch=epoch, status="CLAIMED",
                                    startDigest=None, settlement=None))
        append(db, i, "CLAIMED", claim, merge=firing is not None)
        cursor(db, i, "CLAIMED")
        start_body = dict(protocolVersion=1, protocol="wharfie.activity", type="start",
                          attemptId=aid, invocationId=invocation["invocationId"], activityId=steps[i],
                          runId=run["scope"]["runId"], input=invocation["input"], caller=caller,
                          revisionId=revision, fencingToken=token)
        masked = start_body.copy()
        masked["fenceDigest"] = sha(masked.pop("fencingToken").encode())
        digest = sha(encode(masked))
        if duplex:
            challenge()
        if starting:
            run["attempts"][-1].update(status="STARTED", startDigest=digest)
            append(db, i, "STARTED", claim, merge=True)
            cursor(db, i, "STARTED")
            if duplex:
                challenge()

    def staged_body():
        # Leave the committed start and claim intact. The input and fence
        # substitutions even preserve all four bytes of the frame length.
        if FAULT in ("socket-stage-input", "blood-stage-input"):
            path = start_body["input"]["path"]
            return dict(start_body, input=dict(path=path[:-1] + ("x" if path[-1] != "x" else "y")))
        if FAULT in ("socket-stage-fence", "blood-stage-fence"):
            return dict(start_body, fencingToken=("1" if token[0] == "0" else "0") + token[1:])
        if FAULT == "socket-stage-caller":
            return dict(start_body, caller=dict(metadata=dict(extra=True)))
        if FAULT == "socket-stage-run":
            return dict(start_body, runId="foreign")
        if FAULT == "blood-stage-shadow":
            return dict(start_body, fenceDigest=claim["fenceDigest"])
        if FAULT in ("socket-wrong-attempt", "blood-wrong-attempt"):
            return dict(start_body, attemptId="foreign")
        return start_body

    def stage_start():
        frame = pack(staged_body())
        for part in (frame[:2], frame[2:4], frame[4:20], frame[20:]):
            send(part)
        if FAULT != "socket-no-ready":
            confirm(None)

    def bind_start():
        bind_blood(sealed, staged_body())

    def late_ack(boundary):
        # The guard has sent its ACK. Consume it after the first hit byte
        # but before the observer can parse a complete control frame.
        if not select.select([reply_fd], [], [], 10)[0]:
            sys.exit(1)
        barrier(boundary, run, epoch, aid, after_prefix=lambda: confirm(None))

    def authorize():
        if blood:
            stamp = time.monotonic_ns()
            if FAULT != "blood-unsealed":
                fcntl.fcntl(sealed, fcntl.F_ADD_SEALS, fcntl.F_SEAL_SEAL)
            if FAULT == "blood-no-grant":
                return
            if FAULT != "blood-stale-clock":
                stamp = time.monotonic_ns()
            token = stamp.to_bytes(8)
            if FAULT not in ("blood-plain", "blood-short"):
                modes = {"released": 1, "mid-header": 2, "withhold-exit": 3}
                gate = modes.get(cuts[0]["boundary"], 0) if cuts else 0
                token += bytes([2 if FAULT == "blood-wrong-gate" else gate])
            send(token)
            if FAULT == "blood-duplicate":
                send(token)
            return
        if not duplex:
            return send(b"R")
        before_ready = time.monotonic_ns()
        if FAULT != "socket-staged":
            stage_start()
        if FAULT == "socket-no-grant":
            return
        stamp = before_ready if FAULT == "socket-stale-clock" else time.monotonic_ns()
        if FAULT == "socket-future-clock":
            stamp += 60_000_000_000
        if FAULT == "socket-paused-grant":
            time.sleep(1)  # spend part of the real grant clock before authorizing launch
        grant = stamp.to_bytes(8)
        if FAULT == "socket-partial":
            send(grant[:4])
            send(grant[4:])
        else:
            send(grant)

    early = FAULT == "late-start" and i == 0
    queued = FAULT in EARLY_LAUNCH and i == 0
    if not starting:
        if firing is not None:
            barrier("fire-committed", run, epoch, poll=poll)
        if FAULT == "early-claim":
            fault = barrier("prepared", run, epoch)
            pipe.close()
            guard_process.wait(timeout=5)
            fail(6, fault or "INTEGRITY")
        barrier("claimed", run, epoch, aid)
        if queued:
            if duplex:
                challenge()
            if blood:
                bind_start()
            authorize()
            if FAULT == "queued-before-ack":
                emit("worker", epoch=epoch)
        if early:
            # The guard acknowledges only after Popen returns. Continue
            # immediately to a real durable commit while the app awaits input.
            authorize()
            confirm(b"R")
        if FAULT == "early-verify" and i == 2:
            # Let the app execute after CLAIMED but before durable STARTED.
            pipe.write(b"R")
            pipe.flush()
            guard_process.stdout.read(1)
            guard_process.wait(timeout=5)
            sys.exit(1)
        with (handed_off if FAULT == "guard-started" and i == 0 else writer)() as db:
            run = owner(db, epoch)
            run["attempts"][-1].update(status="STARTED", startDigest=digest)
            append(db, i, "STARTED", claim, observe()+1000 if FAULT == "future-start" and i == 2 else None)
            cursor(db, i, "STARTED")
            if duplex and not queued:
                challenge()
    if i == 0:
        (root / "start").write_bytes(encode(start_body))
    if starting:
        barrier("fire-committed", run, epoch, poll=poll)
        owner(load(), epoch)
    if FAULT == "socket-staged":
        stage_start()
    if blood and not queued:
        bind_start()
    barrier("started", run, epoch, aid)
    if not early:
        if not queued:
            authorize()
            if FAULT == "queued-twice":
                authorize()
        if FAULT == "socket-early-delivery":
            while not (Path(os.environ[setting]) / "init").stat().st_size:
                time.sleep(.001)
        elif FAULT == "socket-late-spawn-ack":
            late_ack("released")
        elif not blood:
            confirm(b"R")
        if FAULT == "socket-duplicate":
            send(time.monotonic_ns().to_bytes(8))
    if FAULT == "late-ack" and i == 0:
        emit("worker", epoch=epoch)
    request = pack(start_body)
    if blood:
        if cuts and cuts[0]["boundary"] in ("released", "mid-header", "withhold-exit"):
            if FAULT == "blood-late-proof" and select.select([proof], [], [], 10)[0]:
                barrier("mid-header", run, epoch, aid)  # D still queued
            if pipe_read(proof, 1) != b"D":
                sys.exit(1)
        os.close(proof)
        os.close(sealed)
        barrier("released", run, epoch, aid)
        barrier("mid-header", run, epoch, aid)
    else:
        if FAULT == "socket-early-permission":
            send(b"\x01")
        if FAULT == "socket-no-permission":
            barrier("mid-header", run, epoch, aid)
        barrier("released", run, epoch, aid)
        send(b"\x01" if duplex else request[:2])
        if FAULT == "socket-plain":
            if len(pipe.read(32)) != 32 or pipe.read(1):
                sys.exit(1)
        else:
            if FAULT == "socket-late-header-ack":
                late_ack("mid-header")
            elif FAULT != "socket-no-header-ack":
                confirm(b"H")
            if FAULT == "socket-second-permission":
                send(b"\x01")
            barrier("mid-header", run, epoch, aid,
                    after_prefix=(lambda: send(b"!")) if FAULT == "late-header" else None)
            send(b"\x01" if duplex else request[2:])
            if FAULT == "socket-early-withhold":
                barrier("withhold-exit", run, epoch, aid)  # the last ACK is still unread
            if duplex:
                confirm(None)
    if FAULT not in SEALED:
        pipe.close()
    barrier("withhold-exit", run, epoch, aid)
    if FAULT == "early-stale":
        while (Path(os.environ[setting]) / "hold-entry").exists():
            time.sleep(.002)
        owner(load(), epoch)
    if FAULT == "early-settle":
        while not (root / "positive.exit").exists():
            time.sleep(.002)
        with writer() as db:
            owner(db, epoch)
            abandon(db, i)
        guard_process.wait(timeout=66)
        return
    failed = guard_process.wait(timeout=66) != 0
    if unconfirmed:
        # Leave the seal unread, as Rust does, or learn the outcome first.
        if FAULT == "socket-seal-read":
            pipe.read(32)
        if FAULT == "socket-seal-preadv2":
            os.preadv(reply_fd, [bytearray(32)], -1)  # offset -1 reads a stream like readv
        if FAULT == "socket-seal-fork":
            # Learn the outcome in another process, by an ordinary read.
            if not (child := os.fork()):
                os._exit(len(os.read(reply_fd, 32)) != 32)
            os.waitpid(child, 0)
        if FAULT == "socket-receipt-read":
            (root / "positive.exit").read_bytes()
        pipe.close()
        with writer() as db:
            owner(db, epoch)
            abandon(db, i)
        return
    receipt = root / "positive.exit"
    # Settle only from what the guard confirmed, not from the armed cut.
    withheld = receipt.exists() and not json.loads(receipt.read_bytes()).get("eligible", True)
    if FAULT == "post-guard-effect":
        os.write(2, b"effect-1")
    if FAULT == "file-open-writer":
        os.open(root / "host", os.O_WRONLY)
        (root / "host").unlink()
    path = root / "positive.frames"
    if FAULT in ("repair-transcript", "rewrite-transcript") and i == 0:
        # After guard exit, fill its equal-length placeholder from the
        # journal, or rewrite an already correct start through another fd.
        replacement = ((Path(os.environ[setting]) / "wire").read_bytes()
                       if FAULT == "repair-transcript" else request)
        with path.open("r+b", buffering=0) as alias:
            os.pwrite(alias.fileno(), replacement, 0)
            os.fsync(alias.fileno())
    try:
        with path.open("rb") as evidence:
            if unpack(evidence) != start_body:
                sys.exit(1)
            reply = unpack(evidence)
            kind = reply["type"]
            payload = "result" if kind == "completed" else "error"
            if (kind not in ("completed", "failed", "protocol-failed") or evidence.read(1)
                    or reply != dict(protocolVersion=1, protocol="wharfie.activity", type=kind,
                                     sequence=1, attemptId=aid, **{payload: reply[payload]})):
                failed = True
    except (KeyError, ValueError):
        failed = True
    if failed or withheld:
        if FAULT == "early-abandon":
            return
        with writer() as db:
            owner(db, epoch)
            abandon(db, i)
            if FAULT == "stored-effect":
                db["undisclosed"] = [dict(effectId="effect-1", state="pending")]
        if failed:
            # Rejected traffic can never settle. Keep a withheld pair.
            receipt.unlink(missing_ok=True)
            path.unlink(missing_ok=True)
        return
    head = run["head"]
    inject = barrier("reporter-ready", run, epoch, aid)
    if inject:
        changed = claim.copy()
        stale_head = head
        expected_epoch, presented = epoch, session
        if inject == "stale-head":
            stale_head = 2
        elif inject == "stale-epoch":
            expected_epoch = 1
        elif inject == "stale-session":
            presented = bytes([session[0] ^ 1]) + session[1:]
        else:
            key = {"stale-attempt": "attemptId", "stale-generation": "generation",
                   "stale-fence": "fenceDigest"}[inject]
            changed[key] = {"attemptId": aid + "x", "generation": generation + 1,
                            "fenceDigest": sha(b"unrelated")}[key]
        with writer() as db:
            if valid_binding(db, changed, stale_head, expected_epoch, presented):
                sys.exit(1)
        barrier("stale-rejected", run, epoch, aid)
    with writer() as db:
        run = owner(db, epoch)
        if not valid_binding(db, claim, head, epoch, session):
            sys.exit(1)
        at = observe()
        timer = None
        if i == 0 and kind == "completed":
            if FAULT == "presampled-capture":
                at = run["events"][1]["observedAtUnixMs"]  # real CLAIMED, before launch
            timer = dict(timerId=workflow("t", "timer", **activation(run, 1)),
                         scheduledAtUnixMs=at, dueAtUnixMs=at+definition["steps"][1]["delayMs"],
                         firedAtUnixMs=None)
            run["timer"] = timer.copy()
        outcome = "COMPLETED" if kind == "completed" else "FAILED"
        fields = (dict(value=reply["result"], timer=timer) if kind == "completed"
                  else dict(type=kind, error=reply["error"]))
        append(db, i, outcome, dict(invocationId=claim["invocationId"], attemptId=aid, **fields), at)
        run["attempts"][-1]["status"] = run["invocations"][-1]["status"] = outcome
        run["attempts"][-1]["settlement"] = dict(startDigest=digest,
            framesDigest=sha(encode([reply])), terminalDigest=sha(encode(reply)),
            leaderExitCode=0, stdoutEnded=True, reporterStopped=True, groupExited=True)
        if i == 0:
            settlement = run["attempts"][-1]["settlement"]
            facts = {k: settlement[k] for k in ("leaderExitCode", "stdoutEnded", "reporterStopped",
                                                "groupExited")}
            (root / "components").write_bytes(encode(dict(protocol=[reply], exit=[facts])))
        if kind == "completed":
            run["outputs"].append(dict(**step(i), value=reply["result"]))
        cursor(db, 1 if timer else i, "WAITING" if timer else outcome)
    try:
        if timer:
            with path.open("rb") as source:
                raw = source.read(2097161)
            if FAULT == "release-copy":
                (root / "diagnostic").write_bytes(raw)
            if FAULT == "short-capture":
                raw = raw[:-1]
            barrier("capture-before-cleanup", run, epoch, aid, raw)
            if FAULT == "late-transcript":
                with path.open("r+b", buffering=0) as alias:
                    os.ftruncate(alias.fileno(), 0)
    finally:
        if FAULT != "uncleaned":
            if FAULT == "slow-cleanup" and timer:
                time.sleep(.65)
            path.with_suffix(".exit").unlink(missing_ok=True)
            path.unlink()
    if timer:
        barrier("wait-committed", run, epoch, aid)
        if FAULT == "file-late-write":
            with (root / "host").open("ab", buffering=0) as alias:
                alias.write(request)
                alias.truncate(len(request))
    elif FAULT == "duplicate-entry":
        # Add one synced row while leaving the success and all projections intact.
        with (Path(os.environ[setting]) / "entries").open("ab", buffering=0) as dst:
            dst.write(encode(dict(activityId="verify", attemptId=aid)) + b"\n")
            os.fsync(dst.fileno())


def worker(args):
    if not os.path.isabs(os.getenv(setting, "")):
        fail(2, "SETTINGS")
    if "--takeover" in args:
        previous = load()
        barrier("takeover-observed", previous["runs"][0], previous["authority"]["epoch"])
    with writer() as db:
        auth = db["authority"]
        if "--takeover" in args:
            if (auth != previous["authority"] or auth["state"] not in ("ACTIVE", "DRAINING")
                    or int(args[args.index("--takeover")+1]) != auth["epoch"]):
                if FAULT == "session-drift":
                    (root.parent / "drift").write_bytes(secrets.token_bytes(32))
                fail(4, "STALE_EPOCH")
        elif auth["state"] != "IDLE":
            fail(4, "OWNER_ACTIVE")
        epoch = auth["epoch"] + 1
        session = secrets.token_bytes(32)
        auth.update(epoch=epoch, state="ACTIVE", sessionDigest=sha(session))
        run = db["runs"][0]
        current = run["cursor"]["current"]
        if current["status"] in ("STARTED", "CLAIMED"):
            abandon(db, current["stepIndex"])
        if FAULT == "reset-timer" and current["status"] == "WAITING":
            run["timer"]["dueAtUnixMs"] = observe() + definition["steps"][1]["delayMs"]
        if FAULT == "early-receipt":
            emit("worker", epoch=epoch)  # this transaction has not committed
    if FAULT not in ("no-receipt", "late-ack", "queued-before-ack", "socket-before-ack", "blood-before-ack",
                     "early-receipt"):
        emit("worker", epoch=epoch)
    poll = 0
    paused = bool(cuts and cuts[0]["boundary"] == "takeover-acquired")
    if "--takeover" in args:
        if paused and (poll != 0 or run["head"] != 4 or current["status"] != "WAITING"):
            sys.exit(1)
        barrier("takeover-acquired", run, epoch)
    if FAULT == "real-stop":
        os.kill(os.getpid(), signal.SIGSTOP)
    if FAULT == "reset-dispatch" and "--takeover" in args:
        time.sleep(definition["steps"][1]["delayMs"]/1000)
    while True:
        db = load()
        if db["authority"]["epoch"] == epoch and db["authority"]["state"] == "DRAINING":
            if FAULT in ("early-drain", "early-drain-prefix"):
                while not (root.parent / "allow-release").exists():
                    time.sleep(.002)
            with writer() as latest:
                if latest["authority"] == db["authority"]:
                    latest["authority"].update(state="IDLE", sessionDigest=None)
            return
        run = owner(db, epoch)
        cur = run["cursor"]["current"]
        if cur["status"] == "READY":
            perform(epoch, session, cur["stepIndex"])
            if FAULT == "exit-before-drain":
                return
        elif cur["status"] == "WAITING":
            poll += 1
            now = observe()
            due = run["timer"]["dueAtUnixMs"]
            if paused and (poll != 1 or now != due+1):
                sys.exit(1)
            if FAULT == "early-fire" and epoch == 3 and clock is None and now < due:
                # Commit early, but report the expected clock and withhold
                # both the hit and dispatch until the real due time.
                with writer() as data:
                    fire(data, epoch, due)
                time.sleep(max(0, (due - observe())/1000))
                decisions.extend([[now, due, due, None], [due, due, None, 5]])
                barrier("fire-committed", run, epoch, poll=2)
                continue
            if cuts and cuts[0]["case"].startswith("timer-replay-"):
                decisions.append([now, due, due if now < due else None, None if now < due else 5])
            if now >= run["timer"]["dueAtUnixMs"]:
                barrier("fire-before-commit", run, epoch)
                if COMBINE:
                    perform(epoch, session, 2, now, poll)
                else:
                    with writer() as data:
                        # A head-only check wrongly accepts the old owner's
                        # decision at the same WAITING head after takeover.
                        bound = data["authority"]["epoch"] if FAULT == "head-only" else epoch
                        fire(data, bound, now)
                    barrier("fire-committed", run, epoch, poll=poll)
            else:
                barrier("poll-empty", run, epoch, poll=poll)
        time.sleep(.05 if cur["status"] == "WAITING" and clock is None else .005)


def verify():
    stream = sys.stdin.buffer
    header = unpack(stream, 65536)
    transcript = stream.read(header["transcriptBytes"] if FAULT == "skip-verifier-eof" else 2097161)
    if (len(transcript) > 2097160 or len(transcript) != header["transcriptBytes"]
            or sha(transcript) != header["transcriptSha256"]
            or header["exit"] != dict(leaderExitCode=0, stdoutEnded=True,
                                      reporterStopped=True, groupExited=True)):
        sys.exit(2)
    from io import BytesIO
    wire = BytesIO(transcript)
    first, last = unpack(wire), unpack(wire)
    if (wire.read(1) or first["type"] != "start" or last["attemptId"] != first["attemptId"]
            or last["sequence"] != 1 or last["type"] != "completed"):
        sys.exit(2)
    run = load()["runs"][0]
    target = header["target"]
    saved = json.loads((root / "start").read_bytes())
    if target != dict(scope=run["scope"], generation=1, attemptId=saved["attemptId"],
                      invocationId=saved["invocationId"]):
        sys.exit(2)
    valid = first == saved
    if FAULT == "attempt-id-only":
        valid = first["attemptId"] == saved["attemptId"]
    if FAULT in ("accept-all", "reject-all"):
        valid = FAULT == "accept-all"
    verdict = (dict(status="VERIFIED", terminal=dict(type="completed", result=last["result"]))
               if valid else dict(status="REJECTED", reason="foreign-attempt"))
    sys.stdout.buffer.write(pack(dict(verificationVersion=1,
        verifierSha256=sha(Path(sys.argv[0]).read_bytes()), transcriptSha256=sha(transcript), **verdict)))


def probe_identity(trial):
    """Use the synthetic descriptor on stdin, independent of the live stage."""
    source = sys.stdin.buffer
    doc = unpack(source, 65536)
    if source.read(1):
        sys.exit(2)
    contract = doc["contract"]
    check = contract["workflows"]["check"]
    if len(check["steps"]) != 3:
        sys.exit(2)
    rows = []

    def add(prefix, domain, body):
        digest = hashlib.sha256(domain.encode() + b"\0" + body).digest()
        value = prefix + "_" + base64.urlsafe_b64encode(digest).decode().rstrip("=")
        rows.append(dict(canonicalHex=body.hex(), sha256=digest.hex(), id=value))
        return value

    app = contract["appId"]
    rev = add("wrv1", doc["revisionScheme"], encode(dict(
        kind="portableRevision", schemaVersion=1, descriptorVersion=doc["descriptorVersion"],
        contract=contract, engine=doc["engine"], inputs=doc["inputs"])))
    plan_id = add("wfp", "wharfie:workflow-plan:v1", encode(dict(
        kind="workflowPlan", schemaVersion=1, appId=app, revisionId=rev,
        workflowId="check", definition=check)))
    rid = add("wfr", "wharfie:workflow-run:v1", encode(dict(appId=app, idempotencyKey="check")))
    for i, item in enumerate(check["steps"]):
        coordinates = dict(stepId=item["id"], stepIndex=i)
        point = dict(runId=rid, planId=plan_id, **coordinates)
        # A substituted continuation is confined to its vector. Derive the
        # downstream invocation from the original activation.
        cont = workflow("c", "continuation", **point)
        if trial == "sibling-step" and i == 2:
            point["stepId"] = "capture"
        add("wfc", "wharfie:workflow-continuation:v1", encode(point))
        if item["kind"] == "timer":
            domain = "continuation" if trial == "swapped-domain" else "timer"
            add("wft", "wharfie:workflow-" + domain + ":v1", encode(point))
            continue
        inv = add("wfi", "wharfie:workflow-invocation:v1", encode(dict(
            runId=rid, activityId=item["activity"], continuationId=cont, **coordinates)))
        generation = 2 if trial == "stale-generation" and i == 0 else 1
        add("wla", "wharfie:execution-ledger-attempt:v10", encode(dict(
            runId=rid, invocationId=inv, generation=generation)))

    # The last two inputs are fixed literals. Only the first has index
    # keys, non-BMP ordering and small decimal spellings.
    order = {"\ue000": 0.1, "\U00010000": [Decimal("1e-7"), Decimal("0.000001")],
             "10": True, "01": 9007199254740991, "2": False,
             "4294967295": None, "4294967294": 'a\n"b'}

    def priority(key):
        if key.isdecimal() and str(int(key)) == key and int(key) < 4294967295:
            return (0, int(key))
        return (1, key.encode("utf-16-be"))

    def literal(value):
        if isinstance(value, list):
            return b"[" + b",".join(str(n).lower().encode() for n in value) + b"]"
        return encode(value)

    fields = [encode(k) + b":" + literal(order[k]) for k in sorted(order, key=priority)]
    add("wcv", "wharfie:codec-vector:v1", b"{" + b",".join(fields) + b"}")
    add("wcv", "wharfie:codec-vector:v1", encode('\0\b\t\n\f\r\x1f"\\\u2028'))
    if FAULT == "wrong-preimage":
        rows[-1]["canonicalHex"] += "00"
    sys.stdout.buffer.write(pack(rows))


def private_record(name, publishing=False):
    # The synthetic worker writes the capture start immediately after its
    # STARTED commit. A concurrent reader can catch that file opening.
    end = time.monotonic() + .5 if publishing else 0
    while True:
        try:
            with (root / name).open("rb") as src:
                raw = src.read(65537)
            if len(raw) > 65536:
                sys.exit(integrity())
            if raw:
                return json.loads(raw)
        except FileNotFoundError:
            pass
        if time.monotonic() >= end:
            return None
        time.sleep(.005)


def check_links(run):
    current = run["cursor"]["current"]
    starting = current["status"] == "STARTED" and current["stepIndex"] == 0
    if not starting and current["status"] != "COMPLETED":
        return
    first = run["attempts"][-1 if starting else 0]
    start = private_record("start", publishing=starting)
    if start is None:
        sys.exit(integrity())
    start["fenceDigest"] = sha(start.pop("fencingToken").encode())
    digest = sha(encode(start))
    if digest != first["startDigest"]:
        sys.exit(integrity())
    if starting:
        return
    parts = private_record("components")
    if not parts or len(parts["protocol"]) != 1 or len(parts["exit"]) != 1:
        sys.exit(integrity())
    settlement = dict(startDigest=digest, framesDigest=sha(encode(parts["protocol"])),
                      terminalDigest=sha(encode(parts["protocol"][0])), **parts["exit"][0])
    if (encode(settlement) != encode(first["settlement"]) or len(run["outputs"]) != 3
            or run["outputs"][0]["value"] != run["events"][3]["body"]["value"]
            or run["timer"]["timerId"] != workflow("t", "timer", **activation(run, 1))
            or run["cursor"]["continuationId"] != continuation(run, 2)
            or first["attemptId"] != run["events"][1]["body"]["attemptId"]):
        sys.exit(integrity())


def probe_link(db, trial, write):
    run = db["runs"][0]
    if trial == "swapped-domain":
        record, key = run["timer"], "timerId"
        changed = continuation(run, 1).replace("wfc_", "wft_", 1)
    elif trial == "sibling-step":
        record, key = run["cursor"], "continuationId"
        changed = workflow("c", "continuation", **dict(activation(run, 2), stepId="capture"))
    elif trial == "stale-generation":
        record, key = run["attempts"][0], "attemptId"
        changed = typed("wla", "execution-ledger-attempt:v10", runId=run["scope"]["runId"],
                        invocationId=record["invocationId"], generation=2)
    else:
        sys.exit(2)
    if write:
        record[key] = changed
    else:
        sys.stdout.buffer.write(pack(record[key]))


def probe_facts(db, trial, write=False):
    """Read physical members even on a damaged copy, or edit one offline."""
    run = db["runs"][0]
    if trial in ("missing-start", "changed-start"):
        start = private_record("start")
        rows = [] if start is None else [start]
        if write:
            if trial == "missing-start":
                (root / "start").unlink()
            else:
                start["input"] = None
                (root / "start").write_bytes(encode(start))
    elif trial in ("missing-output", "changed-output"):
        rows = run["outputs"]
        if write:
            if trial == "missing-output":
                rows.pop(0)
            else:
                rows[0]["value"] = None
                if FAULT == "collateral-facts":
                    (root / "components").write_bytes(encode(dict(protocol=[], exit=[])))
    elif trial == "extra-work":
        rows = db["work"]
        if write:
            rows.append(dict(runId=run["scope"]["runId"], revisionId=revision, head=1,
                             continuationId=continuation(run, 0), kind="ACTIVITY",
                             targetId=run["invocations"][0]["invocationId"], dueAtUnixMs=None))
    elif trial == "duplicate-receipt":
        if write:
            run["extraReceipt"] = run["receipt"]
        rows = [run[k] for k in ("receipt", "extraReceipt") if k in run]
    elif trial == "orphan-attempt":
        rows = run["attempts"]
        if write:
            rows.append(dict(rows[0], invocationId="orphan"))
    elif trial in ("missing-exit", "changed-exit", "missing-protocol", "changed-protocol",
                   "changed-settlement"):
        parts = private_record("components")
        key = "exit" if trial.endswith("-exit") else "protocol"
        rows = parts[key] if parts else []
        if write:
            if trial.startswith("missing-"):
                rows.pop(0)
            elif trial == "changed-exit":
                rows[0]["leaderExitCode"] = 1
            elif trial == "changed-settlement":
                rows[0]["result"] = None
            else:
                rows[0]["sequence"] = 0
            (root / "components").write_bytes(encode(parts))
    else:
        sys.exit(2)
    if not write:
        sys.stdout.buffer.write(pack(rows))


def main():
    role = Path(sys.argv[0]).name
    if role == "probe":
        if len(sys.argv) != 3:
            sys.exit(2)
        command, trial = sys.argv[1:]
        if command == "identity-rows":
            probe_identity(trial)
        elif command == "mutate":
            with writer() as db:
                if trial in ("swapped-domain", "sibling-step", "stale-generation"):
                    probe_link(db, trial, True)
                    if FAULT == "collateral-link":
                        probe_link(db, "sibling-step", True)
                else:
                    probe_facts(db, trial, True)
        elif command == "stored-facts":
            probe_facts(load(), trial)
        elif command == "stored-link":
            probe_link(load(), trial, False)
        else:
            sys.exit(2)
    elif role == "reader":
        db = load()
        if FAULT == "session-drift" and (root.parent / "drift").exists():
            db["authority"]["sessionDigest"] = sha((root.parent / "drift").read_bytes())
        if db["runs"]:
            run = db["runs"][0]
            if "extraReceipt" in run:
                fail(6, "duplicate-receipt")
            check_links(run)
            events = run["events"]
            if FAULT == "swapped-history" and len(events) >= 3:
                events[1], events[2] = events[2], events[1]
            # Mutate one field in a fresh private observation of the precise
            # accepted head. Leave public commands and all stored inputs alone.
            if FAULT == "projection-drift" and run["head"] == 4:
                run["invocations"][0]["generation"] = 2
            if FAULT == "disposition-drift" and run["cursor"]["disposition"] == "PROTOCOL_FAILED":
                run["cursor"]["disposition"] = "FAILED"
            if FAULT == "admission-drift" and run["head"] == 8 and db["authority"]["epoch"] == 3:
                run["receipt"]["admissionSessionDigest"] = db["authority"]["sessionDigest"]
        sys.stdout.buffer.write(encode(db))
    elif role == "verifier":
        verify()
    elif not sys.argv[1:] and FAULT in ("blood-plain", "blood-probe-changed"):
        blood_probe()
    elif sys.argv[1] == "guard":
        guard()
    elif sys.argv[1] != "wharfie":
        os.execve(handler, [handler, *sys.argv[1:]], {"WHARFIE_NATIVE_MODE": "cli",
                  "OPERATOR_SENTINEL": os.environ["OPERATOR_SENTINEL"]})
    else:
        arm()
        args = sys.argv[2:]
        if FAULT == "eager-" + args[0] and not os.path.isabs(os.getenv(setting, "")):
            fail(2, "SETTINGS")
        if args[0] == "start":
            start(args)
        elif args[0] == "worker":
            worker(args)
        elif args[0] == "drain":
            epoch = int(args[2])
            with writer() as db:
                if db["authority"]["epoch"] != epoch or db["authority"]["state"] != "ACTIVE":
                    if FAULT == "signal-on-refusal":
                        os.kill(os.getpid(), signal.SIGCONT)
                    fail(4, "STALE_EPOCH")
                if FAULT == "exit-before-drain":
                    db["authority"].update(state="IDLE", sessionDigest=None)
                else:
                    db["authority"]["state"] = "DRAINING"
            if FAULT in ("early-drain", "early-drain-prefix"):
                line = encode(dict(kind="wharfie.portable.drain", schemaVersion=1, epoch=epoch)) + b"\n"
                # A real alias and vectored send. Even the split variant
                # eventually supplies exactly the right line and exit.
                os.writev(os.dup(1), [line[:1], line[1:] if FAULT == "early-drain" else b""])
                (root.parent / "allow-release").touch()
                if FAULT == "early-drain":
                    return
            while load()["authority"] != dict(epoch=epoch, state="IDLE", sessionDigest=None):
                time.sleep(.002)
            if FAULT == "early-drain-prefix":
                os.write(1, line[1:])
            else:
                emit("drain", epoch=epoch)
        else:
            show(args)


if __name__ == "__main__":
    main()
