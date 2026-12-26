"""Disposable comparison of three runtimes. See README.md for the measurement boundary."""

import argparse
import errno
import json
import math
import os
import platform
import resource
import statistics
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

from paired import HERE, REPO, RUNTIMES, App, build, elapsed, managed_write, signals, timer


def emit(**data):
    print(json.dumps(data, allow_nan=False), flush=True)


def tool(*cmd):
    return subprocess.check_output(cmd, text=True, cwd=REPO).strip()


def delegated_parent():
    # Require the explicitly delegated systemd unit in the documented command.
    # The harness stays in its own leaf; it never moves existing processes.
    line, = Path("/proc/self/cgroup").read_text().splitlines()
    assert line.startswith("0::/") and line.endswith("/wharfie-controller"), line
    parent = (Path("/sys/fs/cgroup") / line[4:]).parent
    assert parent != Path("/sys/fs/cgroup") and parent.stat().st_uid == os.geteuid()
    (parent / "cgroup.subtree_control").write_text("+memory")
    return parent


@contextmanager
def measure(app, parent):
    """Include packaged submitters, observers, resident, its children and shutdown."""
    metrics = {}
    if parent:
        app.group = Path(tempfile.mkdtemp(dir=parent, prefix="trial-"))
    before = resource.getrusage(resource.RUSAGE_CHILDREN)
    failed = False
    try:
        yield metrics
        if parent:
            procs = (app.group / "cgroup.procs").read_text().strip()
            assert not procs, f"surviving processes in {app.group}: {procs}"
            metrics["peakBytes"] = int((app.group / "memory.peak").read_text())
            cpu = dict(line.split() for line in (app.group / "cpu.stat").read_text().splitlines())
            metrics["cpuMs"] = int(cpu["usage_usec"]) / 1000
            # Linux charges a cached page to whichever group touched it first.
            # Without this, a peak looks as if it covered every mapped binary.
            stat = dict(line.split() for line in (app.group / "memory.stat").read_text().splitlines())
            metrics["chargedFileBytesAtEnd"] = int(stat["file"])
        else:
            after = resource.getrusage(resource.RUSAGE_CHILDREN)
            metrics["waitedCpuMs"] = round(1000 * (after.ru_utime + after.ru_stime -
                                                   before.ru_utime - before.ru_stime), 3)
    except BaseException:
        failed = True
        raise
    finally:
        if parent and app.group is not None:
            group = app.group
            app.group = None
            try:
                if failed:
                    kill_file = group / "cgroup.kill"
                    if kill_file.exists():
                        kill_file.write_text("1")
                deadline = time.monotonic() + 5.0
                while True:
                    try:
                        group.rmdir()
                        break
                    except OSError as exc:
                        if exc.errno != errno.EBUSY or time.monotonic() >= deadline:
                            raise
                        time.sleep(0.02)
            except OSError:
                if not failed:
                    raise


def idle(pid):
    if sys.platform != "linux":
        return {"residentRssKiB": int(tool("ps", "-o", "rss=", "-p", str(pid)))}
    proc = Path("/proc") / str(pid)
    assert (proc / "task" / str(pid) / "children").is_file()
    for children in proc.glob("task/*/children"):
        try:
            assert not children.read_text().strip()
        except (FileNotFoundError, ProcessLookupError):
            if children.parent.name == str(pid):
                raise
    fields = {}
    for line in (proc / "smaps_rollup").read_text().splitlines():
        if line.startswith(("Pss:", "Pss_Anon:")):
            key, count, unit = line.split()
            assert unit == "kB"
            fields[key] = int(count)
    return {"pssKiB": fields["Pss:"], "anonymousPssKiB": fields["Pss_Anon:"]}


def disk(*paths):
    files = [f for path in paths for f in path.rglob("*") if f.is_file() and not f.is_symlink()]
    return {"bytes": sum(f.stat().st_size for f in files),
            "allocated": sum(f.stat().st_blocks * 512 for f in files)}


def installed(apps):
    store = disk(*(app.data for app in apps))
    shared = disk(apps[0].cache, apps[0].tmp)
    binaries = sum(app.binary.stat().st_size for app in apps)
    return {"binaries": binaries, "store": store, "cacheAndTmp": shared,
            "totalBytes": binaries + store["bytes"] + shared["bytes"]}


FIXED = ["fixed", False, None]
# Context for one sample. A ratio would be meaningless, and the other side may
# have zero or no such value.
UNPAIRED = {"retainedRejections", "chargedFileBytesAtEnd", "imageBytesReused"}


def wait_batch_drained(typed, names, waits, deadline):
    expected_ids = {typed.runs[name] for name in names}
    while True:
        assert typed.worker.poll() is None, "resident exited before batch drain"
        if typed.rust:
            status = typed.authority()
            if status["ready"] == status["started"] == 0:
                assert status["signals"] == waits
                return
        else:
            items = typed.call("list", "--limit", str(len(names)))["items"]
            assert {item["runId"] for item in items} == expected_ids
            statuses = {item["status"] for item in items}
            assert not statuses.intersection(
                {"FAILED", "BLOCKED", "CANCELLED", "RETIRED_UNKNOWN"}
            ), statuses
            if statuses == {"COMPLETED"}:
                return
        assert time.monotonic() < deadline, "batch did not drain in time"
        time.sleep(0.1)


def workload(runtime, binaries, parent, count, waits):
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory).resolve()
        typed = App(root, runtime, binaries["typed"])
        with measure(typed, parent) as cold:
            started = time.monotonic()
            receipt = typed.start("cold", "fixed", {})
            with typed.resident():
                typed.wait("cold")
                cold["completionMs"] = elapsed(started)
        assert typed.output("cold") == FIXED
        if runtime == "rust":
            image, = typed.cache.glob("rust-demo/node-*")
            identity = image.stat()

        # Admission commits the initial signal waits, with no activity dispatch.
        for index in range(waits):
            item = typed.start(f"approval-{index}", "approval", {})
            assert (item["status"] if typed.rust else item["cursor"]["disposition"]) == "SIGNAL_WAITING"
        with measure(typed, parent) as warm:
            with typed.resident(wait_ready=True):
                typed.start("prime", "fixed", {})
                typed.wait("prime")
                time.sleep(2)
                warm.update(idle(typed.worker.pid))
                serial = []
                for index in range(count):
                    name = f"serial-{index}"
                    started = time.monotonic()
                    typed.start(name, "fixed", {})
                    typed.wait(name)
                    serial.append(elapsed(started))
                warm["serialP95Ms"] = sorted(serial)[math.ceil(count * 0.95) - 1]
                warm["serialMs"] = serial
        assert typed.output("prime") == FIXED
        assert typed.output(name) == FIXED

        with measure(typed, parent) as batch:
            started = time.monotonic()
            names = [f"batch-{i}" for i in range(count)]
            for name in names:
                typed.start(name, "fixed", {})
            batch["admissionMs"] = elapsed(started)
            started = time.monotonic()
            deadline = started + 300
            with typed.resident():
                # Don't charge the batch 100 observer startups. Once the last
                # admission completes, also check that the queue has drained.
                typed.wait(names[-1], timeout=max(1, deadline - time.monotonic()))
                wait_batch_drained(typed, names, waits, deadline)
                batch["drainMs"] = elapsed(started)
        for name in names:
            assert typed.inspect(name)[0] == "COMPLETED"
        assert typed.output(names[-1]) == FIXED
        one = installed([typed])

        gate = App(root, runtime, binaries["gate"])
        with measure(gate, parent) as recovery:
            recovery.update(signals(gate))
        if runtime == "native":
            extracted = [path for path in root.rglob("*") if path.is_file() and os.access(path, os.X_OK)]
            assert not extracted, extracted
        if runtime == "rust":
            retained, = typed.cache.glob("rust-demo/node-*")
            assert identity.st_ino == retained.stat().st_ino
            assert identity.st_mtime_ns == retained.stat().st_mtime_ns
            assert not any(root.glob("*/data/rust-demo/node-*"))
            recovery["imageBytesReused"] = identity.st_size
        return {"revision": receipt["revisionId"], "cold": cold, "warm": warm,
                "batch": batch, "recovery": recovery,
                "oneApp": one, "twoApps": installed([typed, gate])}


def ratios(trials, runtime, baseline):
    """Compare within each trial, so that a slow host affects both sides."""
    summary = {}
    for phase in ("cold", "warm", "batch", "recovery", "oneApp", "twoApps"):
        for key, value in trials[0][baseline][phase].items():
            if not isinstance(value, (int, float)) or key in UNPAIRED:
                continue
            values = [trial[runtime][phase][key] / trial[baseline][phase][key] for trial in trials]
            summary[f"{phase}.{key}"] = [min(values), statistics.median(values), max(values)]
    return summary


def running_order(index):
    """Let each runtime go first, second and third equally often."""
    first = index % len(RUNTIMES)
    return RUNTIMES[first:] + RUNTIMES[:first]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cgroup", action="store_true", help="require delegated cgroup v2")
    parser.add_argument("--full", action="store_true", help="five Linux trials of 100 with --cgroup")
    args = parser.parse_args()
    if not __debug__:
        parser.error("Python assertions are required")
    if args.full and not args.cgroup:
        parser.error("--full requires --cgroup")
    parent = delegated_parent() if args.cgroup else None
    trials, count, waits = (5 if args.full else 1), (100 if args.full else 3), 32
    tools = {"node": tool("node", "-v"), "npm": tool("npm", "-v"), "rust": tool("rustc", "-V")}
    assert tools["rust"].startswith("rustc 1.100.1 ")
    assert tools["node"] == "v" + (REPO / ".nvmrc").read_text().strip()
    assert "npm@" + tools["npm"] == json.loads((REPO / "package.json").read_text())["packageManager"]
    assert (platform.system(), platform.machine()) in [("Linux", "x86_64"), ("Darwin", "arm64")]
    emit(commit=tool("git", "rev-parse", "HEAD"), dirty=bool(tool("git", "status", "--porcelain")),
         command=["python3", "-B", "compare.py", *sys.argv[1:]], tools=tools, kernel=platform.release(),
         host=platform.machine(), cgroup=bool(parent), trials=trials, workflows=count, waits=waits)
    samples = []
    target = HERE / "target"
    target.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target) as directory:
        binaries = build(Path(directory))
        for runtime, apps in binaries.items():
            emit(runtime=runtime, binaryBytes={key: path.stat().st_size for key, path in apps.items()})
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp).resolve()
                # The Rust SDK has no managed effects.
                if runtime != "native":
                    emit(runtime=runtime, managed=managed_write(App(root, runtime, apps["typed"])))
                for name in ("hello", "steady"):
                    if name in apps:
                        emit(runtime=runtime, app=name, timer=timer(App(root, runtime, apps[name]), name == "hello"))
        for index in range(trials):
            sample = {}
            for runtime in running_order(index):
                sample[runtime] = workload(runtime, binaries[runtime], parent, count, waits)
                emit(trial=index + 1, runtime=runtime, sample=sample[runtime])
            samples.append(sample)
    emit(rustOverSeaMinMedianMax=ratios(samples, "rust", "sea"),
         nativeOverSeaMinMedianMax=ratios(samples, "native", "sea"),
         nativeOverRustMinMedianMax=ratios(samples, "native", "rust"))


if __name__ == "__main__":
    main()
