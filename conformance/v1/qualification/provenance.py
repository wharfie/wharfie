"""Bind an M1 observation to a Git snapshot, workflow attempt and producer output."""

import hashlib
import json
import os
import stat
import subprocess

from batch import workflow
from compare import fields, matches, read_input, require, unique_object
from plan import CASE_SHA, SUITE, bundle, encode, sha
from receipts import REPORT_LIMIT, ROOT_MEMBERS
from subjects import BUILDS


REPORTS = ("controls", *(f"{engine}-{kind}" for engine, kind in BUILDS))
MANIFEST = "manifest.json"
LIMIT = 2 << 20
INDEX = {"pr": "f49fc399b97a86e1f7c88a36f18562a942dea53dad358da0f5c23697aad1ec85",
         "promotion": "2623f95d729b4449da3829288ad3796fe977cc270064de7445c086564a255c5f"}


def digest(files):
    result = hashlib.sha256()
    for name in sorted(files, key=str.encode):
        raw = files[name]
        result.update(name.encode() + b"\0" + str(len(raw)).encode() + b"\0" + raw)
    return result.hexdigest()


def git(*args):
    return subprocess.check_output(["git", *args], cwd=SUITE, timeout=30,
                                   stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def snapshot(commit):
    """Measure the same files on producer and aggregator, including every peer recipe."""
    require(matches(commit, "[a-f0-9]{40}") and git("rev-parse", "HEAD") == (commit + "\n").encode(),
            "checkout-commit")
    git("diff", "--quiet", "HEAD", "--", ":/")
    registry, *_ = bundle()
    paths = [*registry["suiteFiles"], "vectors", "driver", "qualification"]
    require(not git("ls-files", "--others", "-z", "--", *paths), "extra-suite-file")
    files = {}
    entries = git("ls-tree", "-rz", commit, "--", *paths)
    for item in entries.rstrip(b"\0").split(b"\0"):
        meta, path = item.split(b"\t", 1)
        mode, kind, oid = meta.split()
        name = path.decode("utf8")
        require(mode in (b"100644", b"100755") and kind == b"blob" and name not in files,
                "suite-entry")
        raw = read_input(SUITE / name, 4 << 20)
        # Compare exact bytes with Git's blob ID even if the index reports a clean file.
        blob = b"blob " + str(len(raw)).encode() + b"\0" + raw
        require(hashlib.sha1(blob, usedforsecurity=False).hexdigest().encode() == oid, "changed-suite")
        files[name] = raw
    cases = {n: b for n, b in files.items() if not n.startswith(("driver/", "qualification/"))}
    driver = {n[7:]: b for n, b in files.items() if n.startswith("driver/")}
    require(len(cases) == 32 and digest(cases) == CASE_SHA, "snapshot-cases")
    require({"run.py", "peer.py", "witness.go"} <= driver.keys()
            and {"qualification/paired.py", "qualification/receipts.py",
                 "qualification/subjects.py", "qualification/plan.py"} <= files.keys(), "snapshot-members")
    return dict(suiteSha256=digest(files), driverSha256=digest(driver), suiteFiles=len(files))


def context(mode, index):
    require(mode in INDEX and index["mode"] == mode and sha(encode(index)) == INDEX[mode], "plan-lock")
    commit = os.environ["CANDIDATE_SHA"]
    run, attempt = os.environ["GITHUB_RUN_ID"], os.environ["GITHUB_RUN_ATTEMPT"]
    require(all(matches(n, r"[1-9][0-9]{0,19}") for n in (run, attempt)), "workflow-id")
    source = snapshot(commit)
    scope = workflow(commit, source["suiteSha256"], int(run), int(attempt))
    return dict(schemaVersion=1, scope=scope, source=source, mode=mode, indexSha256=INDEX[mode],
                producer="paired-producer")


def stamp(raw):
    return dict(bytes=len(raw), sha256=sha(raw))


def seal(directory, origin, measurements, runs, reports):
    """Only called on validated, complete reports. Never archive a raw failure stream."""
    fields(reports, REPORTS)
    fields(runs, REPORTS)
    records = {}
    for name in REPORTS:
        raw = reports[name]
        require(0 < len(raw) <= REPORT_LIMIT, "report-size")
        records[name] = dict(**stamp(raw), **runs[name])
    encoded = encode(dict(origin=origin, measurements=measurements, reports=records))
    require(len(encoded) <= LIMIT, "manifest-size")
    directory.mkdir(mode=0o700)
    for name in REPORTS:
        with (directory / (name + ".jsonl")).open("xb") as stream:
            stream.write(reports[name])
    with (directory / MANIFEST).open("xb") as stream:
        stream.write(encoded)
    return sha(encoded)


def unseal(directory, expected, origin):
    """The expected digest travels in the successful job's output, outside the artifact."""
    require(matches(expected, "[0-9a-f]{64}"), "producer-output")
    require(stat.S_ISDIR(directory.lstat().st_mode), "artifact-directory")
    require(set(os.listdir(directory)) == {MANIFEST, *(n + ".jsonl" for n in REPORTS)},
            "artifact-members")
    raw = read_input(directory / MANIFEST, LIMIT)
    require(sha(raw) == expected, "manifest-digest")
    obj = json.loads(raw.decode("utf8"), object_pairs_hook=unique_object)
    fields(obj, ("origin", "measurements", "reports"))
    require(encode(obj) == raw and encode(obj["origin"]) == encode(origin), "artifact-origin")
    fields(obj["reports"], REPORTS)
    reports = {}
    admissions = set()
    for name in REPORTS:
        record = obj["reports"][name]
        fields(record, ("bytes", "sha256", "elapsedNs", "exit", "namespace", "stores"))
        require(type(record["elapsedNs"]) is int and record["elapsedNs"] > 0
                and type(record["exit"]) is int and record["exit"] == 0
                and record["namespace"] == namespace(origin, name), "producer-run")
        stores = record["stores"]
        if name == "controls":
            require(stores is None, "control-stores")
        else:
            fields(stores, ("ready", "fixtures"))
            # Both detached variants keep the READY names. The two legacy
            # layouts are independently fixed by foreign/legacy.py.
            native = ROOT_MEMBERS[name.split("-")[0]]
            counts = {"legacy-node": 12, "legacy-cargo": 2, "other-schema": native, "partial-marker": native}
            fields(stores["fixtures"], counts)
            digests = set()
            for role, summary in dict(ready=stores["ready"], **stores["fixtures"]).items():
                fields(summary, ("members", "sha256"))
                require(type(summary["members"]) is int and summary["members"] == counts.get(role, native)
                        and matches(summary["sha256"], "[0-9a-f]{64}")
                        and summary["sha256"] not in digests, "store-inventory")
                digests.add(summary["sha256"])
            ready = stores["ready"]["sha256"]
            require(ready not in admissions, "repeated-admission")
            admissions.add(ready)
        data = read_input(directory / (name + ".jsonl"), REPORT_LIMIT)
        require(data and encode(record) == encode(dict(record, **stamp(data))), "report-digest")
        reports[name] = data
    return obj["measurements"], reports


def namespace(origin, name):
    return origin["scope"]["runId"] + "/" + name
