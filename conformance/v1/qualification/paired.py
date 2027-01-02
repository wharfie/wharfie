"""Produce and independently aggregate one complete paired M1 workflow attempt."""

import argparse
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import platform
import selectors
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import traceback

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import batch
import build_verify
from compare import ENGINES, Rejected, distinct_roles, fields, matches, read_input, require
from plan import CASE_SHA, PROFILE, SUITE, encode, prepare, sha
from provenance import REPORTS, context, namespace, seal, unseal
import receipts
import subjects


DRIVER = SUITE / "driver"
REPO = SUITE.parents[1]
TOTAL = {"pr": 624, "promotion": 638}


def bind(work, origin, index, files, measured):
    directory = work / "plan"
    directory.mkdir()
    for name, data in files.items():
        (directory / name).write_bytes(data)
    (directory / "index.json").write_bytes(encode(index))
    return batch.bind(origin["mode"], directory, origin["scope"], measured.handlers, measured.stages)


def header(origin, measurements, control):
    scope = origin["scope"]
    return dict(commit=scope["candidateSha"], caseBundleCommit=scope["candidateSha"],
                caseBundleSha256=CASE_SHA, caseBundleFiles=32, driverSha256=origin["source"]["driverSha256"],
                target=scope["platform"], profile=PROFILE, command="controls" if control else "engine",
                delayMs=2000, promotion=not control and origin["mode"] == "promotion",
                platform=measurements["tools"]["rust"]["glibc"], python=measurements["python"],
                go=measurements["timing"]["go"],
                witnessSha256=measurements["pins"]["variants"]["ordinary"]["sha256"])


def node_identity(node):
    version = subprocess.check_output([node, "--version"], stdin=subprocess.DEVNULL,
                                      stderr=subprocess.DEVNULL, timeout=10).decode().strip()
    require(version == "v" + (REPO / ".nvmrc").read_text().strip().removeprefix("v"), "node-version")
    with node.open("rb") as stream:
        binary = hashlib.file_digest(stream, "sha256").hexdigest()
    return dict(version=version, sha256=binary, packageLockSha256=sha(read_input(REPO / "package-lock.json",
                                                                               16 << 20)))


def measure(root, node, origin, index):
    timing, builds, tools, handlers = build_verify.verify(root, origin["scope"]["candidateSha"], origin["mode"])
    measured = subjects.measure(index, builds, tools, handlers, timing["go"])
    payloads = {}
    for (engine, kind), records in measured.engine.items():
        roles = dict(records[receipts.BASE]["payloads"])
        del roles["handler"]
        payloads[f"{engine}-{kind}"] = roles
    tool_records = {e: json.loads(read_input(root / e / "toolchain.json", 64 << 10)) for e in ENGINES}
    require(os.confstr("CS_GNU_LIBC_VERSION") == tool_records["rust"]["glibc"]
            and platform.machine() == "x86_64" and platform.system() == "Linux", "producer-host")
    inputs = dict(timing=timing, tools=tool_records, pins=measured.pins, payloads=payloads,
                  python=platform.python_version(), node=node_identity(node))
    require(restore(origin, index, inputs) == measured, "producer-measurement")
    return inputs, measured, builds


def restore(origin, index, inputs):
    fields(inputs, ("timing", "tools", "pins", "payloads", "python", "node"))
    tools = build_verify.check_records(index, origin["scope"]["candidateSha"], inputs["timing"], inputs["tools"])
    node = inputs["node"]
    fields(node, ("version", "sha256", "packageLockSha256"))
    require(node["version"] == "v" + (REPO / ".nvmrc").read_text().strip().removeprefix("v")
            and matches(node["sha256"], "[0-9a-f]{64}")
            and node["packageLockSha256"] == sha(read_input(REPO / "package-lock.json", 16 << 20)),
            "node-dependencies")
    measured = subjects.restore(index, inputs["timing"], inputs["pins"], inputs["payloads"])
    # Node and the legacy fixture are outside the engine descriptor. Check
    # those roles at the paired boundary where both measurements are known.
    distinct_roles({node["sha256"]}, {node["packageLockSha256"]}, tools,
                   set(inputs["timing"]["sha256"].values()), {origin["scope"]["suiteSha256"]},
                   {origin["source"]["driverSha256"]}, {measured.pins["changedHandler"]["sha256"]},
                   {CASE_SHA}, {origin["indexSha256"]}, {p["inventorySha256"] for p in index["partitions"]},
                   {r["sourceLocks"][k] for stages in measured.engine.values() for r in stages.values()
                    for k in ("source", "dependencies")},
                   {p["payloads"][role]["sha256"] for p in measured.peers for role in ("engine", "verifier")})
    return measured


def read_report(name, data, origin, inputs, measured, bound):
    info = header(origin, inputs, name == "controls")
    if name == "controls":
        return receipts.controls(data, info, bound, measured.peers, pins=measured.pins)
    key = tuple(name.split("-"))
    other = "blood" if key[0] == "rust" else "rust"
    contender = measured.engine[other, key[1]][receipts.BASE]["payloads"]["engine"]
    return receipts.engine(data, info, bound, *key, measured.engine[key], pins=measured.pins,
                           contender_payload=contender)


def negative_controls(bound, control, partitions, results):
    """Require specific rejections on disposable copies of the *actual* results."""
    caught = [c for c in control if c.get("control") == "same-wrong-answer"]
    require(len(caught) == 2 and {c["combined"] for c in caught} == {False, True},
            "wrong-answer-writers")
    # Remove one catch at a time, retaining the pass summary and the other
    # writer's identical bad answer. Neither can substitute for a real catch.
    for missing in caught:
        try:
            bound.check(bound.scope, [c for c in control if c is not missing], partitions)
        except Rejected as exc:
            require(str(exc) == "control-coverage", "wrong-negative-verdict")
            print("Aggregate rejected missing same-wrong-answer catch; combined =", missing["combined"],
                  flush=True)
        else:
            raise Rejected("aggregate-accepted-negative")
    base = receipts.BASE
    rows = results[base]
    first, *rest = rows
    stale = "1.1" if first["runId"] != "1.1" else "1.2"
    changes = [
        ("missing-case", rest),
        ("missing-engine", [row for row in rows if row["engine"] == "rust"]),
        ("duplicate-result", [*rows, first]),
        ("wrong-runId", [dict(first, runId=stale), *rest]),
        ("wrong-candidateSha", [dict(first, candidateSha=("a" if first["candidateSha"][0] != "a"
                                                          else "b") * 40), *rest]),
        *((status, [dict(first, status=status), *rest]) for status in ("unsupported", "skipped", "timeout")),
    ]
    with tempfile.TemporaryDirectory() as d:
        path = Path(d) / "changed.jsonl"
        checks = [(base, path), *((k, p) for k, p in partitions if k != base)]
        for reason, variant in changes:
            path.write_bytes(b"".join(map(encode, variant)))
            try:
                bound.check(bound.scope, control, checks)
            except Rejected as exc:
                require(str(exc) == reason, "wrong-negative-verdict")
                print("Aggregate rejected", reason, flush=True)
            else:
                raise Rejected("aggregate-accepted-negative")


def compare_all(work, bound, origin, checked, *, negatives):
    fields(checked, REPORTS)
    control = checked["controls"]
    results = {filename: [] for filename in bound.subjects}
    for name in REPORTS[1:]:
        fields(checked[name], results)
        for filename, rows in checked[name].items():
            results[filename].extend(rows)
    partitions = []
    for filename, rows in results.items():
        path = work / (filename + "l")
        with path.open("xb") as out:
            out.writelines(map(encode, rows))
        partitions.append((filename, path))
    total = bound.check(origin["scope"], control, partitions)
    require(total == TOTAL[origin["mode"]], "aggregate-count")
    if negatives:
        negative_controls(bound, control, partitions, results)
    return total


def invoke(argv, env, timeout):
    """Read only bounded stdout. Stderr, unobserved EOF or nonzero status blocks publication."""
    start = time.monotonic()
    data = bytearray()
    with subprocess.Popen(argv, env=env, cwd=REPO, start_new_session=True, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc, \
            selectors.DefaultSelector() as watch:
        try:
            watch.register(proc.stdout, selectors.EVENT_READ)
            watch.register(proc.stderr, selectors.EVENT_READ)
            while watch.get_map():
                remaining = timeout - (time.monotonic() - start)
                require(remaining > 0, "driver-deadline")
                for key, _ in watch.select(remaining):
                    chunk = os.read(key.fd, 65536)
                    if not chunk:
                        watch.unregister(key.fileobj)
                        continue
                    require(key.fileobj is proc.stdout, "driver-stderr")
                    require(len(data) + len(chunk) <= receipts.REPORT_LIMIT, "report-size")
                    data.extend(chunk)
            code = proc.wait(max(0, timeout - (time.monotonic() - start)))
        except BaseException:
            # Cleanup does not contribute evidence for any driver assertion.
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            raise
    if code:
        # The judge's own failure record contains allowlisted assertion names
        # and code locations. Never echo a replay, body, argv or child output.
        lines = data.splitlines()
        if lines and len(lines[-1]) < receipts.LINE_LIMIT:
            last = json.loads(lines[-1])
            if isinstance(last, dict) and last.get("result") == "failed":
                reason = last.get("assertion")
                locations = last.get("location")
                if matches(reason, "[a-z0-9-]{1,80}") and isinstance(locations, list) and all(
                        matches(s, r"[a-z_]+\.py:[0-9]{1,6}") for s in locations):
                    print("Judge failure:", reason, *locations[:12], flush=True)
        raise Rejected("driver-exit")
    return bytes(data)


@contextmanager
def arguments(name, work, builds, node, cargo):
    if name == "controls":
        yield ["controls", "--handler", builds["rust", "test"].handler], None
        return
    # Import the driver only on the producer and only for live fixture construction.
    if str(DRIVER) not in sys.path:
        sys.path.insert(1, str(DRIVER))
    import ready
    engine, kind = name.split("-")
    selected = builds[engine, kind]
    opposite = builds["blood" if engine == "rust" else "rust", kind]
    cmd = ["engine", "--engine", engine, "--schema", selected.schema]
    for key in ("handler", "program", "reader", "loader_lock", "runtime_lock"):
        cmd.extend(["--" + key.replace("_", "-"), getattr(selected, key)])
    if selected.release:
        cmd.append("--release")
    else:
        cmd.extend(["--verifier", selected.verifier, "--probe", selected.probe])
    if selected.promotion:
        cmd.append("--promotion")
    with ready.inputs(work / "roots", selected, opposite, node, cargo) as (path, stores):
        yield [*cmd, "--root-inputs", path], stores


def failure(name, exc):
    # Fixed diagnostics only, including the location in the adapter on a new trace shape.
    label = str(exc) if isinstance(exc, Rejected) and matches(str(exc), "[A-Za-z0-9-]{1,80}") else "input"
    lines = [f"{Path(f.filename).name}:{f.lineno}" for f in traceback.extract_tb(exc.__traceback__)
             if Path(f.filename).is_relative_to(SUITE) and matches(Path(f.filename).name, r"[a-z_]+\.py")]
    print("Rejected", name, label, type(exc).__name__, *lines[-12:], file=sys.stderr, flush=True)


def produce(root, destination, origin, index, files):
    node = Path(shutil.which("node")).resolve(strict=True)
    inputs, measured, builds = measure(root, node, origin, index)
    runs, reports, checked = {}, {}, {}
    with tempfile.TemporaryDirectory() as tmp:
        directory = Path(tmp).resolve(strict=True)
        bound = bind(directory, origin, index, files, measured)
        for name in REPORTS:
            print("Collecting", name, flush=True)
            work = directory / name
            work.mkdir(mode=0o700)
            env = dict(PATH=os.environ["PATH"], HOME=str(work), TMPDIR=str(work), LC_ALL="C",
                       CGO_ENABLED="0", GOTOOLCHAIN="local", GOENV="off", GOWORK="off", GOPROXY="off",
                       GOCACHE=str(directory / "go"), CANDIDATE_SHA=origin["scope"]["candidateSha"])
            try:
                with arguments(name, work, builds, node, root / build_verify.FIXTURE) as (args, stores):
                    argv = [sys.executable, "-E", "-s", "-S", "-B", DRIVER / "run.py", *args]
                    # Time the driver process alone. Store preparation and the
                    # report checks are harness work, not a cost of the build.
                    begin = time.monotonic_ns()
                    raw = invoke(argv, env, 40 * 60)
                    elapsed = time.monotonic_ns() - begin
                checked[name] = read_report(name, raw, origin, inputs, measured, bound)
                reports[name] = raw
                runs[name] = dict(exit=0, namespace=namespace(origin, name), stores=stores,
                                  elapsedNs=elapsed)
                print("Validated", name, len(raw), "bytes;", runs[name]["elapsedNs"], "ns", flush=True)
            except Exception as exc:
                failure(name, exc)
            # Do not continue with changed inputs. A failed observation can
            # still leave useful independent diagnostics for the other builds.
            require(context(origin["mode"], index) == origin, "changed-source")
            after, images, _ = measure(root, node, origin, index)
            require(encode(inputs) == encode(after) and images == measured, "changed-build")
        require(checked.keys() == set(REPORTS), "incomplete-producer")
        total = compare_all(directory, bound, origin, checked, negatives=False)
    digest = seal(destination, origin, inputs, runs, reports)
    require(unseal(destination, digest, origin) == (inputs, reports), "artifact-round-trip")
    print("Produced", total, "engine results; manifest_sha256=" + digest, flush=True)
    if "GITHUB_OUTPUT" in os.environ:
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="ascii") as output:
            print("manifest_sha256=" + digest, file=output)
    return digest


def aggregate(path, digest, origin, index, files):
    inputs, reports = unseal(path, digest, origin)
    measured = restore(origin, index, inputs)
    with tempfile.TemporaryDirectory() as tmp:
        directory = Path(tmp)
        bound = bind(directory, origin, index, files, measured)
        checked = {name: read_report(name, reports[name], origin, inputs, measured, bound)
                   for name in REPORTS}
        total = compare_all(directory, bound, origin, checked, negatives=True)
    print("Verified", total, "engine results;", len(files), "partitions; 22 judge controls;"
          " 19 caught variants; 2 retimed exercises")
    return total


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("produce", "aggregate"))
    parser.add_argument("mode", choices=TOTAL)
    parser.add_argument("directory", type=Path)
    parser.add_argument("destination_or_digest")
    args = parser.parse_args()
    try:
        index, files = prepare(args.mode)
        origin = context(args.mode, index)
        print(encode(origin).decode().strip(), flush=True)
        if args.operation == "produce":
            produce(args.directory, Path(args.destination_or_digest), origin, index, files)
        else:
            aggregate(args.directory, args.destination_or_digest, origin, index, files)
    except Exception as exc:
        failure(args.operation, exc)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
