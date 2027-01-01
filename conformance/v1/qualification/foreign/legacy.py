"""Create ordinary, disposable stores using the existing two legacy openers."""

import json
from pathlib import Path
import secrets
import subprocess
from tempfile import TemporaryDirectory

from .files import absolute, capture, create, materialize, require
from .portable import detached, one


CONTROL = "applications/steady-file/state/control"
DATA = f"{CONTROL}/lmdb/data.mdb"
CARGO_DB = "wharfie/app-steady-file-rs.sqlite3"


def invoke(work, command):
    env = {"HOME": str(work), "TMPDIR": str(work), "PATH": str(work / "empty"),
           "WHARFIE_DATA_ROOT": str(work / "store")}
    result = subprocess.run(command, cwd=work, env=env, umask=0o077, timeout=30,
                            stdin=subprocess.DEVNULL, capture_output=True)
    require(result.returncode == 0, f"legacy {Path(command[0]).name} exit {result.returncode}")
    return result.stdout


def node_store(work, executable, target):
    token = secrets.token_hex(16)

    def run(operation):
        raw = invoke(work, [executable, Path(__file__).with_name("node.mjs"), operation, token])
        require(raw == f"{operation}:closed\n".encode(), "LMDB close")

    run("seed")
    original = capture(work / "store")
    expected = {"applications", "applications/steady-file", "applications/steady-file/state",
                CONTROL, DATA, f"{CONTROL}/lmdb/lock.mdb"}
    for part in ("lmdb", ".lmdb-init"):
        expected.update(f"{CONTROL}/{part}{suffix}"
                        for suffix in ("", "/wharfie-holder.lock", "/wharfie-holder.json"))
    require(original.files.keys() == expected and original.files[DATA], "Node layout")
    # A native read can update lock.mdb. Preserve the closed bytes first,
    # then prove the record in a separate process on the disposable original.
    saved = materialize(target, original.files)
    run("read")
    after = capture(work / "store")
    volatile = f"{CONTROL}/lmdb/lock.mdb"
    require(after.files == original.files | {volatile: after.files[volatile]}, "LMDB data drift")
    return saved


def cargo_store(work, executable, target):
    source = work / "input"
    source.write_bytes(b"disposable\n")
    command = [executable, "wharfie"]
    queued = json.loads(invoke(work, [*command, "start", "--name", "check", "--", "input"]))
    original = capture(work / "store")
    require(original.files.keys() == {"wharfie", CARGO_DB}, "Cargo layout")
    inspected = json.loads(invoke(work, [*command, "inspect", "--name", "check"]))
    require(queued == inspected and capture(work / "store") == original, "Cargo cold read")
    require(queued["appId"] == "steady-file-rs" and queued["workflowId"] == "verify-stable"
            and queued["name"] == "check" and queued["status"] == "READY"
            and queued["eventCount"] == 0 and queued["epoch"] == 0, "Cargo admission")
    with detached(original.files[CARGO_DB]) as db:
        require(one(db, "PRAGMA user_version") == (4,), "Cargo format")
        require(one(db, "SELECT slot,revision,epoch,mode,owner FROM authority")
                == (1, queued["revisionId"], 0, "IDLE", None), "Cargo authority")
        require(one(db, "SELECT name,seq,phase,due_ms FROM pending") == ("check", 0, "READY", None)
                and one(db, "SELECT count(*) FROM events") == (0,), "Cargo queue")
        name, request = one(db, "SELECT name,request FROM runs")
        request = json.loads(request)
        require(name == "check" and request["input"] == {"path": str(source)}
                and all(request[key] == queued[key] for key in
                        ("appId", "revisionId", "workflowId", "planId", "runId")), "Cargo request")
    return materialize(target, original.files)


def legacy(out, node, cargo):
    roots = {}
    for name, executable, make in (("legacy-node", node, node_store),
                                   ("legacy-cargo", cargo, cargo_store)):
        with TemporaryDirectory(dir=out) as scratch:
            work = Path(scratch)
            create(work / "empty")
            create(work / "store")
            roots[name] = make(work, absolute(executable), out / name)
    return roots
