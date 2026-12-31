"""Build and exercise the same apps through each packaged operator CLI."""

import hashlib
import json
import os
import platform
import shutil
import signal
import subprocess
import time
from contextlib import contextmanager
from pathlib import Path


HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
# What coordinates and what runs the activities: Node for both, Rust and Node,
# or Rust for both.
RUNTIMES = ("sea", "rust", "native")
APPS = {
    "typed": HERE / "tests/typed-app",
    "gate": REPO / "test/fixtures/apps/workflow-crash",
    "hello": REPO / "examples/hello-world/showcase/resumable-hello/app",
    "steady": REPO / "examples/steady-file",
}
# The same workflows with activities in Rust. See sdk/rust/apps/src/bin.
NATIVE = {"typed": "typed-workflows", "gate": "workflow-crash", "steady": "fixture-steady-file"}


def build(directory):
    """Use one local-only host target, one locked release profile and fresh outputs."""
    host = {"Linux": "linux-x64-glibc", "Darwin": "darwin-arm64"}[platform.system()]
    target = "node" + (REPO / ".nvmrc").read_text().strip() + "-" + host
    binaries = {runtime: {} for runtime in RUNTIMES}
    # Both the bridge and the SDK example can produce a steady-file-rs.
    bridge_target = directory / "cargo-bridge"
    native_target = directory / "cargo-native"
    for name, source in APPS.items():
        # The hello example lives in another npm workspace. Put identical
        # sources under this package's self-reference for both builders.
        src = directory / name
        shutil.copytree(source, src, ignore=shutil.ignore_patterns(".wharfie", "dist", "node_modules"))
        env = dict(os.environ, WHARFIE_APP_DIR=str(src), WHARFIE_DATA_ROOT=str(directory))
        output = directory / (name + "-sea")
        cmd = ["node", REPO / "bin/wharfie", "app", "package", src, "--output-dir", output, "--json"]
        if name in ("gate", "steady"):
            cmd.extend(["--target", target])
        receipt = json.loads(subprocess.check_output(cmd, cwd=REPO, env=env))
        artifact, = receipt["artifacts"]
        binaries["sea"][name] = Path(artifact["path"])
        subprocess.run(
            ["cargo", "build", "--locked", "--release", "--features", "bundled-node",
             "--target-dir", bridge_target],
            cwd=HERE, env=env, check=True,
        )
        binaries["rust"][name] = Path(shutil.copy(
            bridge_target / "release/steady-file-rs", directory / (name + "-rust")
        ))
    # Only Rust and a C compiler: any attempt to run Node would end this build.
    shims = directory / "no-node"
    shims.mkdir()
    for tool in ("node", "npm", "npx"):
        (shims / tool).write_text("#!/bin/sh\necho 'a Node-free build ran Node' >&2\nexit 1\n")
        (shims / tool).chmod(0o755)
    subprocess.run(
        ["cargo", "build", "--locked", "--release", "--package", "resident-apps",
         "--manifest-path", REPO / "sdk/rust/Cargo.toml", "--target-dir", native_target],
        cwd=HERE, env=dict(os.environ, PATH=f"{shims}{os.pathsep}{os.environ['PATH']}"), check=True,
    )
    for name, program in NATIVE.items():
        binaries["native"][name] = Path(shutil.copy(
            native_target / "release" / program, directory / (name + "-native")
        ))
    return binaries


def elapsed(start):
    return round((time.monotonic() - start) * 1000, 3)


class App:
    """All state, caches and command arguments belong to a disposable trial."""

    def __init__(self, root, runtime, binary):
        # Both Rust coordinators have the same operator CLI.
        self.rust = runtime != "sea"
        self.binary = binary
        self.home = root / binary.name.split("-sha256-")[0]
        self.data = self.home / "data"
        self.tmp = root / "tmp"
        self.cache = root / "cache"
        for path in (self.home, self.data, self.tmp, self.cache, root / "empty"):
            path.mkdir(mode=0o700, exist_ok=True)
            path.chmod(0o700)
        self.env = dict(HOME=self.home, TMPDIR=self.tmp, PATH=root / "empty",
                        WHARFIE_DATA_ROOT=self.data)
        if runtime == "rust":
            self.env["WHARFIE_RUST_NODE_CACHE"] = self.cache
        self.runs = {}
        self.worker = None
        self.group = None

    def join_group(self):
        # Called in the forked child before exec; also covers grandchildren.
        (self.group / "cgroup.procs").write_text("0")

    def options(self):
        return dict(cwd=self.home, env=self.env,
                    preexec_fn=self.join_group if self.group else None)

    def call(self, *args, rejection=False, conflict=False, discard=False):
        cmd = [self.binary, "wharfie", *args]
        if not self.rust:
            cmd.insert(cmd.index("--") if "--" in cmd else len(cmd), "--json")
        result = subprocess.run(cmd, **self.options(), timeout=40, stderr=subprocess.PIPE,
                                stdout=subprocess.DEVNULL if discard else subprocess.PIPE)
        assert result.returncode == int(rejection or conflict), (args[0], result.stderr[:500])
        if conflict:
            message = b"delivery ID conflicts" if self.rust else b"persist the workflow signal delivery"
            assert message in result.stderr and not result.stdout
        if not discard and not conflict:
            return json.loads(result.stdout)

    def start(self, name, workflow=None, value=None, argv=None):
        key = "--name" if self.rust else "--idempotency-key"
        tail = ["--", *argv] if argv else ["--workflow", workflow, "--input", json.dumps(value)]
        receipt = self.call("start", key, name, *tail)
        self.runs[name] = receipt["runId"]
        return receipt

    def address(self, name):
        return ("--name", name) if self.rust else ("--run-id", self.runs[name])

    def inspect(self, name):
        state = self.call("inspect", *self.address(name))
        if self.rust:
            assert state["runId"] == self.runs[name]
            status = state["status"]
            return ("TIMER_WAITING" if status == "WAITING" else status), state
        assert state["integrity"]["verified"] and state["run"]["runId"] == self.runs[name]
        return state["workflowCursor"]["disposition"], state

    def wait(self, name, status="COMPLETED", timeout=35):
        deadline = time.monotonic() + timeout
        while True:
            assert self.worker.poll() is None, "resident exited before completion"
            current, state = self.inspect(name)
            if current == status:
                return state
            assert current not in (
                "FAILED",
                "PROTOCOL_FAILED",
                "UNCERTAIN",
                "ACTIVITY_UNCERTAIN",
                "CANCELLED",
                "COMPLETED",
            ), current
            assert time.monotonic() < deadline, (name, current, status)
            time.sleep(0.1)

    def output(self, name):
        flags = [] if self.rust else ["--confirm-sensitive-output"]
        result = self.call("output", *self.address(name), *flags)
        if self.rust:
            assert result["status"] == "COMPLETED"
            return result["output"]
        assert result["integrity"]["verified"] and result["snapshot"]["status"] == "COMPLETED"
        return result["terminal"]["result"]

    def authority(self):
        if self.rust:
            return self.call("worker-status")
        return self.call("coordinator", "inspect")["observedAuthority"]

    def takeover(self):
        """Called only after reaping our exact SIGKILLed process."""
        if self.rust:
            observed = self.authority()
            assert observed["status"] == "RUNNING" and observed["epoch"] == self.owner["epoch"]
            return ["--takeover", str(observed["epoch"])]
        inspection = self.call("coordinator", "inspect")
        predecessor = inspection["observedAuthority"]
        assert inspection["integrity"]["verified"] and predecessor["status"] == "ACTIVE"
        assert predecessor["authorityId"] == self.owner["authorityId"]
        path = self.home / "inspection.json"
        with path.open("x") as handle:
            json.dump(inspection, handle)
        result = self.call("coordinator", "takeover", "--inspection-file", path,
                           "--coordinator-id", "paired-successor", "--request-id", "paired-handoff",
                           "--confirm-authority-replacement")
        assert result["observedAuthority"] == predecessor
        assert result["resultAuthority"]["status"] == "RELEASED"
        assert result["resultAuthority"]["epoch"] == predecessor["epoch"] + 1
        return []

    def lifecycle_ready(self):
        lifecycle = self.call("admission", "status")["lifecycle"]
        return bool(lifecycle and lifecycle["status"] == "READY")

    @contextmanager
    def resident(self, replace=False, wait_ready=False):
        args = ["--concurrency", "1"] if self.rust else []
        if replace:
            args.extend(self.takeover())
        self.worker = subprocess.Popen(
            [self.binary, "wharfie", "worker", *args], **self.options(), stdout=subprocess.DEVNULL
        )
        try:
            deadline = time.monotonic() + 30
            while True:
                assert self.worker.poll() is None and time.monotonic() < deadline
                owner = self.authority()
                if owner and owner["status"] == ("RUNNING" if self.rust else "ACTIVE"):
                    if not replace or owner["epoch"] > self.owner["epoch"]:
                        if self.rust or not wait_ready or self.lifecycle_ready():
                            self.owner = owner
                            break
                time.sleep(0.05)
            yield
            if self.worker.returncode is None:
                if self.rust:
                    self.call("worker-stop", "--epoch", str(self.owner["epoch"]))
                else:
                    self.worker.terminate()
                assert self.worker.wait(timeout=30) == 0
        finally:
            if self.worker.poll() is None:
                self.worker.kill()
                self.worker.wait()

    def kill(self):
        self.worker.kill()
        assert self.worker.wait(timeout=10) == -signal.SIGKILL


def timer(app, hello):
    sample = app.home / "sample"
    sample.write_bytes(b"before")
    receipt = app.start("timer", argv=["Ada" if hello else sample])
    with app.resident():
        before = app.wait("timer", "TIMER_WAITING")
        app.kill()
    sample.write_bytes(b"changed")
    with app.resident(replace=True):
        after = app.wait("timer", "TIMER_WAITING")
        if app.rust:
            assert before["completedActivities"] == after["completedActivities"] == 1
            assert before["eventCount"] == after["eventCount"] == 3
            assert before["timerId"] == after["timerId"]
            due = before["dueAtUnixMs"]
            assert after["dueAtUnixMs"] == due
        else:
            assert before["timers"] == after["timers"] and len(after["timers"]) == 1
            assert before["attempts"] == after["attempts"] and len(after["attempts"]) == 1
            due = before["timers"][0]["dueAt"]
        assert time.time() * 1000 < due, "missed the actual restart window"
        time.sleep(max(0, due / 1000 - time.time()))
        final = app.wait("timer")
    if app.rust:
        assert final["completedActivities"] == 2 and final["eventCount"] == 6
    else:
        assert len(final["attempts"]) == 2 and before["attempts"][0] in final["attempts"]
        fired, = final["timers"]
        assert fired["dueAt"] == due and fired["firedAt"] >= due
    result = app.output("timer")
    if hello:
        assert result == "Hello, Ada!"
    else:
        assert result["stable"] is False and result["path"] == str(sample)
        for key, contents in [("baseline", b"before"), ("current", b"changed")]:
            assert result[key]["sha256"] == hashlib.sha256(contents).hexdigest()
    return {"revision": receipt["revisionId"], "deadlineMs": due, "activities": 2}


def signals(app):
    marker = app.home / "entries"
    receipt = app.start("gate", "timer-signal-chain", {"markerPath": str(marker)})
    payload = {"markerPath": str(marker), "stepIndex": 7}

    def send(delivery, name="continue", value=payload, **kwargs):
        return app.call("signal", *app.address("gate"), "--signal", name, "--delivery-id",
                        delivery, "--payload", json.dumps(value), **kwargs)

    def reject(reason, reused, name="continue"):
        decision = send(reason, name, rejection=True)
        assert decision["outcome"] == "rejected" and decision["reused"] is reused
        assert decision["rejectionReason"] == reason

    reject("early-signal", False)
    def wait_id():
        state = app.wait("gate", "SIGNAL_WAITING")
        return (state if app.rust else state["workflowCursor"])["signalWaitId"]

    with app.resident(wait_ready=True):
        original = wait_id()
        reject("unexpected-signal", False, "wrong")
        start = time.monotonic()
        app.kill()
    with app.resident(replace=True, wait_ready=True):
        assert wait_id() == original
        send("release", discard=True)
        replay = send("release")
        assert replay["outcome"] == "accepted" and replay["reused"] is True
        app.wait("gate")
        recovery = elapsed(start)
        send("release", value={"changed": True}, conflict=True)
        reject("late-signal", False)
    for reason in ("early-signal", "unexpected-signal", "late-signal"):
        reject(reason, True, "wrong" if reason == "unexpected-signal" else "continue")
    assert send("release")["reused"] is True
    assert app.output("gate") == {**payload, "stepIndex": 8}
    assert marker.read_text() == "enter:0\nenter:7\n"
    return {"revision": receipt["revisionId"], "killThroughCompletionMs": recovery,
            "entries": [0, 7], "retainedRejections": 3}


def managed_write(app):
    command = ["run", "--name"] if app.rust else ["activity", "run", "--idempotency-key"]
    value = json.dumps([{"key": "order", "value": "first"}, {"key": "order", "value": "next"}])
    for name, expected in [("one", [True, False]), ("one", [True, False]), ("two", [False, False])]:
        receipt = app.call(*command, name, "--activity", "save", "--input", value)
        assert app.runs.setdefault(name, receipt["runId"]) == receipt["runId"]
        assert app.output(name) == expected
    assert (app.home / "visits").read_text() == "save\nsave\n"
    return {"revision": receipt["revisionId"], "submissions": 3, "physicalEntries": 2}
