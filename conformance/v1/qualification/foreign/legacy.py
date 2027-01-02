"""Create ordinary, disposable stores using the existing two legacy openers."""

import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

from .files import capture, create, materialize, require
from .portable import decode, detached, one, same_json


# The packaged Node controlPath for appId steady-file, relative to dataRoot.
CONTROL = "applications/steady-file/state/control"
DATA = f"{CONTROL}/lmdb/data.mdb"
CARGO_DB = "wharfie/app-steady-file-rs.sqlite3"
NODE_FIXTURES = Path(__file__).absolute().parents[4] / "test/fixtures"


def invoke(work, command, *, instruction=None, recorder=None):
    env = {"HOME": str(work), "TMPDIR": str(work), "PATH": str(work / "empty"),
           "WHARFIE_DATA_ROOT": str(work / "store")}
    if recorder:
        env["WHARFIE_TEST_LMDB_OPEN_LOG"] = str(recorder)
    result = subprocess.run(command, cwd=work, env=env, umask=0o077, timeout=30,
                            stdin=subprocess.DEVNULL if instruction is None else None,
                            input=instruction, capture_output=True)
    require(result.returncode == 0, f"legacy {Path(command[0]).name} exit {result.returncode}")
    return result.stdout


def node_store(work, executable, target):
    # Drive the unchanged single-holder test programs as separate processes.
    # A rerouted or failed open cannot establish that this copy is readable.
    control = work / "store" / CONTROL
    command = [executable, "--require", NODE_FIXTURES / "lmdb-open-recorder.cjs"]

    def run(script, argument, instruction, read_only):
        log = work / (script + ".jsonl")
        raw = invoke(work, [*command, NODE_FIXTURES / script, control, argument],
                     instruction=instruction, recorder=log)
        opened = decode(log.read_bytes())
        require(opened["path"] == str(control / "lmdb") and opened["readOnly"] is read_only
                and type(opened["pid"]) is int and opened["pid"] > 0,
                "unexpected native LMDB open")
        return [decode(line) for line in raw.splitlines()], opened["pid"]

    writer, pid = run("local-store-host-child.js", "0", b"stop\n", False)
    require(len(writer) == 2 and writer[0]["ready"] is True and same_json(writer[0]["pid"], pid)
            and same_json(writer[1], {"stopped": True}) and type(writer[0]["endpoint"]) is str
            and os.path.isabs(writer[0]["endpoint"])
            and not os.path.lexists(writer[0]["endpoint"]),
            "LMDB writer shutdown")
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
    reader, _ = run("local-store-host-reader.js", "reroute", b"parallel\n", True)
    require(same_json(reader, [{"ready": True}, {"found": 2}]), "LMDB cold read")
    after = capture(work / "store")
    volatile = f"{CONTROL}/lmdb/lock.mdb"
    require(after.files.keys() == expected
            and after.stamps[volatile][:2] == original.stamps[volatile][:2]
            and all(after.files[name] == original.files[name] for name in expected - {volatile})
            and all(after.stamps[name] == stamp for name, stamp in original.stamps.items()
                    if name != volatile), "LMDB data drift")
    return saved


def cargo_store(work, executable, target):
    source = work / "input"
    source.write_bytes(b"disposable\n")
    command = [executable, "wharfie"]
    queued = decode(invoke(work, [*command, "start", "--name", "check", "--", "input"]))
    original = capture(work / "store")
    require(original.files.keys() == {"wharfie", CARGO_DB}, "Cargo layout")
    inspected = decode(invoke(work, [*command, "inspect", "--name", "check"]))
    require(same_json(queued, inspected) and capture(work / "store") == original, "Cargo cold read")
    require(queued["appId"] == "steady-file-rs" and queued["workflowId"] == "verify-stable"
            and queued["name"] == "check" and queued["status"] == "READY"
            and same_json(queued["eventCount"], 0) and same_json(queued["epoch"], 0),
            "Cargo admission")
    with detached(original.files[CARGO_DB]) as db:
        require(one(db, "PRAGMA user_version") == (4,), "Cargo format")
        require(one(db, "SELECT slot,revision,epoch,mode,owner FROM authority")
                == (1, queued["revisionId"], 0, "IDLE", None), "Cargo authority")
        require(one(db, "SELECT name,seq,phase,due_ms FROM pending") == ("check", 0, "READY", None)
                and one(db, "SELECT count(*) FROM events") == (0,), "Cargo queue")
        name, request = one(db, "SELECT name,request FROM runs")
        request = decode(request)
        ids = ("appId", "revisionId", "workflowId", "planId", "runId")
        require(name == "check" and same_json(request["input"], {"path": str(source)})
                and all(type(queued[key]) is str and queued[key] and request[key] == queued[key]
                        for key in ids), "Cargo request")
    return materialize(target, original.files)


def legacy(out, node, cargo):
    roots = {}
    for name, executable, make in (("legacy-node", node, node_store),
                                   ("legacy-cargo", cargo, cargo_store)):
        with TemporaryDirectory(dir=out) as scratch:
            work = Path(scratch)
            create(work / "empty")
            create(work / "store")
            roots[name] = make(work, executable, out / name)
    return roots
