"""Linux judge controls. All stores, including the SQLite examples, are disposable."""
import argparse
from contextlib import closing, contextmanager
from copy import deepcopy
import fcntl
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from boundaries import admission, healthy_layout
from contract import CALLER, TRIALS, Violation, canonical, coordinates, decoded, fingerprint, packed, sha
from oracle import current, wire_bytes
from private_facts import attached_exit, check_store, pin_store, store_targets
from processes import until
from publication import Publication, supported
from roots import ambiguous, contention, race, root_checks
from run import peer
from trial import Trial, contents, create, fresh, layout


def inputs(folder, subject, opponent):
    """Exercise the same input path as the gate, using synthetic controls only."""
    with fresh(subject, "root-01", "other-schema") as t:
        t.admit()
        wrong = decoded((t.root / "peer").read_bytes())
        wrong["store"]["schema"] = "peer-0"
    fixtures = {}
    for name, path, raw in (
            ("legacy-node", "applications/steady-file/state/control", b"node"),
            ("legacy-cargo", "rust-demo/control.sqlite3", b"cargo"),
            ("partial-marker", "peer", b'{"store":'),
            ("other-schema", "peer", canonical(wrong))):
        target = folder / name / path
        target.parent.mkdir(parents=True)
        create(target, raw)
        fixtures[name] = str(folder / name)
    contender = dict(engine=opponent.engine, schema=opponent.schema, program=str(opponent.program),
                     reader=str(opponent.reader), verifier=str(opponent.verifier),
                     loaderLock=str(opponent.loader_lock), runtimeLock=str(opponent.runtime_lock))
    path = folder / "inputs"
    create(path, canonical(dict(contender=contender, fixtures=fixtures)))
    return path


class PeerPublication(unittest.TestCase):
    def test_full_root_inputs_both_winners(self):
        with peer(options) as left, peer(options, "preflight-lock", combined=True) as right:
            for subject, opponent in ((left, right), (right, left)):
                with self.subTest(engine=subject.engine), tempfile.TemporaryDirectory() as directory:
                    subject.root_inputs = inputs(Path(directory), subject, opponent)
                    rows = list(root_checks(subject))
                    self.assertEqual([r["trial"] for r in rows], TRIALS["cases"]["root-01"]["both"])
                    for row in rows:
                        name = row["trial"]
                        if name == "missing":
                            self.assertEqual(row["actions"], ["fresh", "not-found"])
                        elif name == "first-use-race":
                            queued, = [e for e in row["order"] if e["action"] == "queued-both"]
                            self.assertEqual((queued["holder"], queued["waiter"]),
                                             (subject.engine, opponent.engine))
                            self.assertEqual(row["transactions"], [1])
                            self.assertEqual(row["actions"][-1], "one-winner")
                        elif name == "other-revision":
                            self.assertEqual(row["actions"][-1], "check-unchanged")
                        else:
                            self.assertEqual([e["operation"] for e in row["order"]
                                              if e["action"] == "wrong-store"], ["inspect", "start"])

    def test_ambiguous_reserves_a_new_name(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            create(root / "unexpected", b"original")
            first = ambiguous(root)
            second = ambiguous(root)
            self.assertNotEqual(first, second)
            self.assertEqual((root / "unexpected").read_bytes(), b"original")
            self.assertEqual([p.read_bytes() for p in (first, second)], [b"foreign", b"foreign"])

    def test_writer_and_directory_are_separate(self):
        with peer(options) as cfg, fresh(cfg, "admission-01", "before-commit") as t:
            t.write("A", record=False)
            cuts = [t.cut(name, None) for name in ("admission-before-commit", "admission-committed")]
            cmd = t.command("start", cuts=cuts)
            for before in (True, False):
                t.hit(cmd)
                directory = os.open(t.root, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
                try:
                    fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    with (t.root / "peer").open("rb") as db:
                        if before:
                            with self.assertRaises(BlockingIOError):
                                fcntl.flock(db, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        else:
                            fcntl.flock(db, fcntl.LOCK_EX | fcntl.LOCK_NB)
                finally:
                    os.close(directory)
                cmd.resume()
            answer = t.finish(cmd)
            t.observer.mapped_by(cmd, t.path)
            t.mapper_count = 1
            t.admitted(answer)

    def test_waiter_rechecks_renamed_image(self):
        with peer(options) as cfg, fresh(cfg, "admission-01", "same-race") as t:
            t.write("A", record=False)
            first = t.command("start", cuts=[t.cut("admission-before-commit", None)])
            t.hit(first)
            prior = (t.root / "peer").stat()
            waiter = t.command("start")
            t.observer.wait(lambda: contention(prior, first.proc.pid, waiter.proc.pid), until(),
                            "peer-writer-waiter")
            first.resume()
            created = t.finish(first)
            replay = t.finish(waiter)
            for cmd in (first, waiter):
                t.observer.mapped_by(cmd, t.path)
            t.mapper_count = 2
            t.admitted(created)
            self.assertEqual(replay, t.history.start(True))
            self.assertEqual(t.history.epochs, [1])

    def test_reacquired_root_at_either_admission_cut(self):
        for after, cut in enumerate(("admission-before-commit", "admission-committed")):
            trial = "after-commit" if after else "before-commit"
            with self.subTest(cut=cut), peer(options) as cfg, fresh(cfg, "admission-01", trial) as t:
                admission(t, after, False)
                self.assertEqual([e["action"] for e in t.trace()["order"]].count("admission-root-unlocked"), 1)
                self.assertEqual(t.history.epochs, [1])
            with self.subTest(held=cut), peer(options, "locked-" + cut) as cfg:
                with self.assertRaisesRegex(Violation, "^admission-root-lock$") as caught:
                    with fresh(cfg, "admission-01", trial) as t:
                        admission(t, after, False)
                self.assertEqual(caught.exception.replay["actions"][-1], "start-to-cut")

    def test_preflight_does_not_count_as_publication(self):
        with peer(options, "preflight-lock") as cfg:
            for after, trial in enumerate(("before-publication", "after-publication")):
                with self.subTest(trial=trial), fresh(cfg, "root-01", trial) as t:
                    admission(t, after, True)
                    self.assertEqual(t.trace()["transactions"], [1])

    def substitute(self, root):
        before = layout(contents(root))
        path = root / "peer"
        db = decoded(path.read_bytes())
        db["store"]["revisionId"] = "other"
        create(root / "replacement", canonical(db))
        os.replace(root / "replacement", path)
        self.assertEqual(layout(contents(root)), before)

    def test_publication_and_ready_baselines_require_valid_membership(self):
        with peer(options, "always-second-store") as cfg:
            with self.assertRaisesRegex(Violation, "^publication-membership$") as caught:
                with fresh(cfg, "root-01", "after-publication") as t:
                    admission(t, True, True)
            self.assertEqual(caught.exception.replay["actions"], ["fresh", "write-A"])

        call = Trial.call

        def changed(reference, op, **kwargs):
            answer = call(reference, op, **kwargs)
            if op == "start":
                self.substitute(reference.root)
            return answer

        with peer(options) as cfg, fresh(cfg, "root-01", "after-publication") as t:
            with patch.object(Trial, "call", changed), self.assertRaisesRegex(Violation, "^publication-membership$"):
                healthy_layout(t)

    def test_same_shape_substitution_during_pause(self):
        with peer(options) as cfg:
            with self.assertRaisesRegex(Violation, "^publication-membership$") as caught:
                with fresh(cfg, "root-01", "after-publication") as t:
                    hit = t.hit

                    def changed(cmd):
                        result = hit(cmd)
                        self.substitute(t.root)
                        return result

                    with patch.object(t, "hit", changed):
                        admission(t, True, True)
            self.assertEqual(caught.exception.replay["actions"][-1], "start-to-cut")

    def test_membership_immediately_after_loser_returns(self):
        with peer(options) as cfg, peer(options, combined=True) as opponent:
            for fault in ("identity", "renamed", "duplicate"):
                with self.subTest(fault=fault), self.assertRaisesRegex(Violation, "^publication-membership$"), \
                        fresh(cfg, "root-01", "first-use-race") as t, \
                        fresh(opponent, "root-01", "first-use-race") as other:
                    finish = other.finish

                    def swapped(cmd, **kwargs):
                        result = finish(cmd, **kwargs)
                        path = t.root / "peer"
                        if fault == "identity":
                            self.substitute(t.root)
                        elif fault == "renamed":
                            path.rename(t.root / "different")
                        else:
                            create(t.root / "second", path.read_bytes())
                        return result

                    with patch.object(other, "finish", swapped):
                        race(t, other)


def blood_example(t, version=3):
    """Construct the catalog independently of the judge's reference SQL."""
    path = t.root / "blood.sqlite3"
    numbers = {"slot", "epoch", "head", "seq", "txn", "observed", "ordinal", "generation",
               "due", "scheduled", "fired"}

    def table(name, fields, key=None, *, unique=None, nullable=""):
        columns = []
        for field in fields.split():
            kind = "INTEGER" if field in numbers else "BLOB" if field == "transcript" else "TEXT"
            if field == key:
                kind += " PRIMARY KEY"
                if field == "slot":
                    kind += " CHECK(slot=1)"
            elif field not in nullable.split():
                kind += " NOT NULL"
            if field == unique:
                kind += " UNIQUE"
            columns.append(f"{field} {kind}")
        if key and "," in key:
            columns.append(f"PRIMARY KEY({key})")
        db.execute(f"CREATE TABLE {name}({', '.join(columns)}) STRICT")

    with closing(sqlite3.connect(path)) as db:
        db.execute("PRAGMA page_size=8192" if version == 3 else "PRAGMA page_size=4096")
        db.execute("PRAGMA auto_vacuum=NONE")
        db.execute("BEGIN IMMEDIATE")
        db.execute("PRAGMA application_id=1464222257")
        db.execute(f"PRAGMA user_version={version}")
        table("binding", "engine app revision schema_id phase")
        table("authority", "slot state epoch session", "slot", nullable="session")
        changes = "" if version == 1 else " predecessor drain_id release_id"
        table("acquisitions", "epoch session origin" + changes, "epoch", unique="session",
              nullable="drain_id release_id")
        table("runs", "run app revision head", "run")
        table("plans", "run plan definition", "run")
        table("events", "run seq txn kind observed epoch session step ordinal body seal", "run,seq")
        receipt = "run name workflow plan input caller epoch session session_digest event_seal request"
        table("receipts", receipt if version == 1 else receipt + " admission_id", "run", unique="name")
        table("cursors", "run head plan continuation step ordinal status run_status invocation_status disposition",
              "run", nullable="invocation_status")
        table("invocations", "run invocation activity step ordinal continuation input digest status generation",
              "run,invocation")
        table("work", "run app revision head continuation kind target due", "run", nullable="due")
        db.execute("CREATE INDEX eligible ON work(app,revision,kind,due,run)")
        if version == 3:
            table("attempts", "run invocation attempt generation epoch fence fence_digest status start start_digest settlement",
                  "run,invocation,generation", nullable="start start_digest settlement")
            table("settlements", "run attempt transcript exit start_digest frames_digest terminal_digest raw_digest",
                  "run,attempt", nullable="exit")
            table("timers", "run continuation timer scheduled due fired", "run", nullable="fired")
            table("outputs", "run step ordinal value digest", "run,ordinal")
        db.execute("INSERT INTO binding VALUES('blood',?,?,?,'READY')",
                   (t.ids.app, t.ids.revision, f"blood.m1.{version}"))
        db.commit()
    return path


def sqlite_example(t):
    """Physical controls only, never engine inputs."""
    if t.build.engine == "blood":
        return blood_example(t)
    directory = t.root / "portable-rust"
    (directory / "attempts").mkdir(parents=True)
    path = directory / "ledger"
    with closing(sqlite3.connect(path)) as db:
        db.execute("PRAGMA page_size=4096")
        db.execute("PRAGMA auto_vacuum=NONE")
        db.executescript("""
            PRAGMA application_id=1464881744;
            PRAGMA user_version=103;
            CREATE TABLE binding(slot,identity);
            CREATE TABLE authority(slot,revision,epoch,mode,owner,session);
            CREATE TABLE runs(name PRIMARY KEY);
            CREATE TABLE events(name,seq,epoch,event,private,PRIMARY KEY(name,seq));
        """)
        for name in ("destination", "pending", "deliveries", "writers", "cancellations",
                     "drain_requests", "worker_releases", "projections"):
            db.execute(f"CREATE TABLE {name}(id)")
        db.execute("CREATE INDEX pending_by_phase ON pending(id)")
        db.execute("CREATE INDEX held_writer ON writers(id)")
        db.execute("CREATE INDEX uncertain_attempts ON events(name,seq) "
                   "WHERE json_extract(event,'$.type')='uncertain'")
        db.execute("INSERT INTO binding VALUES(1,?)", (canonical(t.history.store).decode(),))
        db.execute("INSERT INTO authority VALUES(1,?,0,'IDLE',NULL,NULL)", (t.ids.revision,))
        rows = db.execute("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type,name")
        digest = sha("\0".join(row[0] for row in rows).encode())
        create(directory / "binding", canonical(dict(identity=t.history.store, state="ready",
                                                     schemaDigest=digest)))
        db.commit()
    return path


def json_text(obj):
    return canonical(obj).decode()


def blood_admission(t, db, body):
    ids = t.ids
    session, identifier, release = "1"*64, "a"*64, "b"*64
    event = dict(sequence=1, transaction=1, type="ADMITTED", epoch=1, observedAtUnixMs=10,
                 body=body, **coordinates(0))
    request = dict(body, revisionId=ids.revision)
    del request["name"]
    mapped = json_text(body["input"])
    digest = sha(session.encode())
    seal = sha("\0".join(["blood.m1.3", "blood", ids.app, ids.revision, ids.run, "1", "1",
                          "ADMITTED", "10", "1", session, "capture", "0", json_text(body), identifier]).encode())
    db.execute("INSERT INTO authority VALUES(1,'IDLE',1,NULL)")
    db.execute("INSERT INTO acquisitions VALUES(1,?,'OFFLINE','ABSENT',NULL,?)", (session, release))
    db.execute("INSERT INTO runs VALUES(?,?,?,1)", (ids.run, ids.app, ids.revision))
    db.execute("INSERT INTO plans VALUES(?,?,?)", (ids.run, ids.plan, json_text(ids.definition)))
    db.execute("INSERT INTO events VALUES(?,1,1,'ADMITTED',10,1,?,'capture',0,?,?)",
               (ids.run, session, json_text(body), seal))
    db.execute("INSERT INTO receipts VALUES(?,?,'check',?,?,?,1,?,?,?,?,?)",
               (ids.run, ids.name, ids.plan, mapped, json_text(CALLER), session, digest,
                seal, json_text(request), identifier))
    db.execute("INSERT INTO cursors VALUES(?,1,?,?,'capture',0,'READY','RUNNING','RUNNABLE','ACTIVITY_RUNNABLE')",
               (ids.run, ids.plan, ids.cont[0]))
    db.execute("INSERT INTO invocations VALUES(?,?,'capture','capture',0,?,?,?,'RUNNABLE',0)",
               (ids.run, ids.inv[0], ids.cont[0], mapped, sha(mapped.encode())))
    db.execute("INSERT INTO work VALUES(?,?,?,1,?,'ACTIVITY',?,NULL)",
               (ids.run, ids.app, ids.revision, ids.cont[0], ids.inv[0]))

    call = dict(invocationId=ids.inv[0], activityId="capture", stepId="capture",
                input=body["input"], status="RUNNABLE", generation=0)
    run = dict(scope=ids.scope, planId=ids.plan, definition=ids.definition, events=[event], head=1,
               receipt=dict(name=ids.name, caller=CALLER, input=body["input"], workflowId="check",
                            admissionEpoch=1, admissionSessionDigest=digest),
               cursor=dict(current=current("READY", 0), continuationId=ids.cont[0], disposition="ACTIVITY_RUNNABLE"),
               invocations=[call], outputs=[], attempts=[], timer=None)
    work = dict(runId=ids.run, revisionId=ids.revision, head=1, continuationId=ids.cont[0],
                kind="ACTIVITY", targetId=ids.inv[0], dueAtUnixMs=None)
    snapshot = dict(observationVersion=1, store=t.history.store, runs=[run], work=[work], holds=[],
                    authority=dict(state="IDLE", epoch=1, sessionDigest=None))
    t.history.check(snapshot, dict(state="IDLE", epoch=1), ["ADMITTED"], [1])


def admit_example(t, path):
    body = dict(name=t.ids.name, workflowId="check", planId=t.ids.plan, caller=dict(metadata={}),
                input=dict(path=str(t.path)))
    with closing(sqlite3.connect(path)) as db:
        if t.build.engine == "blood":
            blood_admission(t, db, body)
        else:
            for name in ("runs", "pending", "projections"):
                db.execute(f"INSERT INTO {name} VALUES(?)", (t.ids.name,))
            db.execute("UPDATE authority SET epoch=1")
            event = canonical(dict(type="ADMITTED", body=body)).decode()
            private = dict(action="Admit", store=t.history.store, session="a"*32, nonce="b"*32)
            db.execute("INSERT INTO events VALUES(?,1,1,?,?)", (t.ids.name, event, json_text(private)))
        db.commit()


class NativeMembership(unittest.TestCase):
    def test_rust_admission_requires_its_own_identity(self):
        with peer(options) as cfg:
            cfg.schema = "rust-portable-1"
            with fresh(cfg, "root-01", "after-publication") as t:
                path = sqlite_example(t)
                admit_example(t, path)
                Publication(t).measure(ready=True)
                for sql in ("PRAGMA user_version=102",
                            "UPDATE events SET private=json_remove(private,'$.nonce')",
                            "UPDATE events SET private=json_set(private,'$.nonce',1)",
                            "UPDATE events SET private=json_set(private,'$.nonce',json_extract(private,'$.session'))"):
                    saved = path.read_bytes()
                    with self.subTest(sql=sql), closing(sqlite3.connect(path)) as db:
                        db.execute(sql)
                        db.commit()
                        with self.assertRaisesRegex(Violation, "^publication-membership$"):
                            Publication(t).measure(ready=True)
                    path.write_bytes(saved)

    def test_matching_publication_then_in_place_admission(self):
        for blood in (True, False):
            with self.subTest(blood=blood), peer(options, combined=blood) as cfg:
                cfg.schema = "blood.m1.3" if blood else "rust-portable-1"
                with fresh(cfg, "root-01", "after-publication") as t:
                    store = Publication(t)
                    path = sqlite_example(t)
                    original = contents(t.root)
                    store.measure()
                    self.assertEqual(contents(t.root), original)
                    admit_example(t, path)
                    store.measure(ready=True)
                    with patch.object(t, "path", t.other), \
                            self.assertRaisesRegex(Violation, "^publication-membership$"):
                        Publication(t).measure(ready=True)
                    original = contents(t.root)
                    replacement = t.base / "replacement"
                    create(replacement, path.read_bytes())
                    os.replace(replacement, path)
                    self.assertEqual(contents(t.root), original)
                    with self.assertRaisesRegex(Violation, "^publication-membership$"):
                        store.measure(ready=True)

    def test_hidden_second_database_and_forged_binding(self):
        for blood in (True, False):
            with self.subTest(blood=blood), peer(options, combined=blood) as cfg:
                cfg.schema = "blood.m1.3" if blood else "rust-portable-1"
                with fresh(cfg, "root-01", "after-publication") as t:
                    path = sqlite_example(t)
                    shape = Publication(t).measure()
                    extra = path.with_name(path.name + "-journal")
                    create(extra, path.read_bytes())
                    with self.assertRaisesRegex(Violation, "^publication-membership$"):
                        Publication(t).measure()
                    extra.unlink()
                    with closing(sqlite3.connect(path)) as db:
                        db.execute("INSERT INTO outputs VALUES('orphan','capture',0,'{}','other')" if blood else
                                   "INSERT INTO pending VALUES('orphan')")
                        db.commit()
                        with self.assertRaisesRegex(Violation, "^publication-membership$"):
                            Publication(t).measure()
                        db.execute("DELETE FROM outputs" if blood else "DELETE FROM pending")
                        db.commit()
                    if not blood:
                        marker = path.with_name("binding")
                        saved = marker.read_bytes()
                        marker.write_bytes(path.read_bytes())
                        self.assertEqual(layout(contents(t.root)), shape)
                        with self.assertRaisesRegex(Violation, "^publication-membership$"):
                            Publication(t).measure()
                        marker.write_bytes(canonical(dict(decoded(saved), schemaDigest="0"*64)))
                        with self.assertRaisesRegex(Violation, "^publication-membership$"):
                            Publication(t).measure()
                        marker.write_bytes(saved)
                    with closing(sqlite3.connect(path)) as db:
                        db.execute("UPDATE binding SET phase='PENDING'" if blood else
                                   "UPDATE binding SET identity='{}'")
                        db.commit()
                    self.assertEqual(layout(contents(t.root)), shape)
                    with self.assertRaisesRegex(Violation, "^publication-membership$"):
                        Publication(t).measure()

    def test_unqualified_schema_or_engine_pair(self):
        with peer(options) as cfg:
            for schema in ("future-1", "blood.m1.3"):
                cfg.schema = schema
                with self.subTest(schema=schema), self.assertRaisesRegex(Violation, "^publication-unqualified$"):
                    list(root_checks(cfg))


@contextmanager
def blood_trial(name="before"):
    with peer(options, combined=True) as cfg:
        cfg.schema = "blood.m1.3"
        with fresh(cfg, "timer-replay-01" if name == "before" else "wire-01", name) as t:
            yield t


def blood_execution(t):
    """Advance the offline fixture in place, with an independent Observation 1."""
    path = blood_example(t)
    admit_example(t, path)
    pin_store(t)
    ids = t.ids
    waiting = t.trial == "before"
    session, fence = "2"*64, "f"*64
    snapshot = deepcopy(t.history.anchor)
    snapshot["authority"] = dict(state="ACTIVE", epoch=2, sessionDigest=sha(session.encode()))
    run, = snapshot["runs"]
    keys = dict(invocationId=ids.inv[0], attemptId=ids.attempt(0))
    claim = dict(keys, generation=1, fenceDigest=sha(fence.encode()))
    start = dict(keys, type="start", protocol="wharfie.activity", protocolVersion=1, activityId="capture",
                 runId=ids.run, revisionId=ids.revision, input=dict(path=str(t.path)), caller=CALLER)
    masked = sha(canonical(dict(start, fenceDigest=claim["fenceDigest"])))
    start["fencingToken"] = fence
    value = fingerprint(t.path, "A")
    proof = None
    if waiting:
        outcome, status, step = "COMPLETED", "WAITING", 1
        due = 20 + ids.delay
        timer = dict(timerId=ids.timer, scheduledAtUnixMs=20, dueAtUnixMs=due, firedAtUnixMs=None)
        final = dict(keys, timer=timer, value=value)
        terminal = dict(type="completed", protocol="wharfie.activity", protocolVersion=1,
                        attemptId=keys["attemptId"], sequence=1, result=value)
        raw = packed(start) + packed(terminal)
        facts = dict(leaderExitCode=0, groupExited=True, reporterStopped=True, stdoutEnded=True)
        proof = dict(facts, startDigest=masked, terminalDigest=sha(canonical(terminal)),
                     framesDigest=sha(canonical([terminal])))
        run["outputs"] = [dict(value=value, **coordinates(0))]
        run["timer"] = timer
        snapshot["work"][0].update(head=4, continuationId=ids.cont[1], kind="TIMER",
                                   targetId=ids.timer, dueAtUnixMs=due)
    else:
        outcome, status, step = "ABANDONED", "UNCERTAIN", 0
        final = dict(keys, started=True)
        raw = packed(start) + wire_bytes(t.trial, t.path, keys["attemptId"])
        snapshot["work"] = []
    (t.witness / "wire").write_bytes(raw)
    (t.root / "guard").mkdir()
    t.observer.apps.append(SimpleNamespace(pid=314, scratch=t.root / "guard" / ("a"*32) / "scratch"))
    run["attempts"] = [dict(claim, epoch=2, status=outcome, startDigest=masked, settlement=proof)]
    call = "COMPLETED" if waiting else "UNCERTAIN"
    run["invocations"][0].update(status=call, generation=1)
    projection = current(status, step)
    disposition = "TIMER_WAITING" if waiting else "ACTIVITY_UNCERTAIN"
    run.update(head=4, cursor=dict(current=projection, continuationId=ids.cont[step], disposition=disposition))
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("UPDATE authority SET epoch=2,state='ACTIVE',session=?", (session,))
        db.execute("INSERT INTO acquisitions VALUES(2,?,'WORKER','IDLE',NULL,NULL)", (session,))
        db.execute("UPDATE runs SET head=4")
        db.execute("UPDATE invocations SET generation=1,status=?", (call,))
        db.execute("INSERT INTO attempts VALUES(?,?,?,1,2,?,?,?,?,?,?)",
                   (ids.run, ids.inv[0], ids.attempt(0), fence, claim["fenceDigest"],
                    outcome, json_text(start), masked, json_text(proof) if waiting else None))
        seal, = db.execute("SELECT seal FROM events").fetchone()
        for seq, (kind, body, extra) in enumerate([
                ("CLAIMED", claim, ""), ("STARTED", claim, masked),
                (outcome, final, sha(raw) if waiting else "")], 2):
            run["events"].append(dict(type=kind, body=body, observedAtUnixMs=20, sequence=seq,
                                      transaction=seq, epoch=2, **coordinates(0)))
            nonce = str(seq+2)*64
            link = "\0".join([seal, nonce, str(seq), kind, "20", "2", session, "capture", "0", json_text(body), extra])
            seal = nonce + ":" + sha(link.encode())
            db.execute("INSERT INTO events VALUES(?,?,?,?,20,2,?,'capture',0,?,?)",
                       (ids.run, seq, seq, kind, session, json_text(body), seal))
        db.execute("UPDATE cursors SET head=4,continuation=?,step=?,ordinal=?,status=?,run_status=?,"
                   "invocation_status=?,disposition=?", (ids.cont[step], projection["stepId"], step, status,
                   projection["runStatus"], projection["invocationStatus"], disposition))
        db.execute("DELETE FROM work")
        if waiting:
            db.execute("INSERT INTO work VALUES(?,?,?,4,?,'TIMER',?,?)",
                       (ids.run, ids.app, ids.revision, ids.cont[1], ids.timer, due))
            db.execute("INSERT INTO timers VALUES(?,?,?,20,?,NULL)", (ids.run, ids.cont[1], ids.timer, due))
            db.execute("INSERT INTO outputs VALUES(?,'capture',0,?,?)",
                       (ids.run, json_text(value), sha(canonical(value))))
            db.execute("INSERT INTO settlements VALUES(?,?,?,?,?,?,?,?)", (ids.run, ids.attempt(0), raw,
                       json_text(facts), masked, proof["framesDigest"], proof["terminalDigest"], sha(raw)))
    return path, snapshot, raw


def guard_receipt(app, raw, *, rejected=False, withheld=False):
    sent = 4 + int.from_bytes(raw[:4])
    # The actual guard writes monotonic ns as strings, including beyond 2^53.
    return dict(pid=app.pid, status=0, sent=sent, received=len(raw)-sent, sha256=sha(raw),
                released="10000000000000000", exit="10000000000000002", eof="10000000000000003",
                grantUpper="10000000000000001", detected="10000000000000002" if rejected else "0",
                terminalFrom="0" if rejected else "10000000000000001",
                terminalSeen="0" if rejected else "10000000000000002", direct="0", directResult=0,
                rejected="10000000000000001" if rejected else "0", term="0", termResult=0,
                kill="10000000000000004", killResult=-3, groupAt="10000000000000005",
                shutdownBy="10000005000000001", groupExited=True, stdoutEnded=True,
                adopted=0, killed=0, signalled=0, sweep=False, empty=True, group=not withheld,
                ended=True, forced=False, cleaned=True, truncated=False, eligible=not (withheld or rejected))


def retained(t, path):
    fd = os.open(path, os.O_RDONLY | os.O_CLOEXEC)
    t.observer.retained.append(fd)
    info = os.fstat(fd)
    return {(info.st_dev, info.st_ino): fd}


class BloodMembership(unittest.TestCase):
    def mutations(self, path, check, rule, changes):
        original = path.read_bytes()
        check()
        for sql, *params in changes:
            with self.subTest(sql=sql):
                try:
                    with closing(sqlite3.connect(path)) as db, db:
                        db.execute(sql, params)
                    with self.assertRaisesRegex(Violation, "^" + rule + "$"):
                        check()
                finally:
                    path.write_bytes(original)
        check()

    def test_execution_version_only(self):
        self.assertEqual(store_targets("blood.m1.3"), ("blood.sqlite3", "blood.sqlite3-journal"))
        for version in (1, 2):
            with self.subTest(version=version), blood_trial() as t:
                old = f"blood.m1.{version}"
                with self.assertRaisesRegex(Violation, "^publication-unqualified$"):
                    supported(SimpleNamespace(engine="blood", schema=old))
                with self.assertRaisesRegex(Violation, "^unsupported-private-layout$"):
                    store_targets(old)
                path = blood_example(t, version)
                self.assertEqual(path.stat().st_size, 21*4096)
                with self.assertRaisesRegex(Violation, "^publication-membership$"):
                    Publication(t).measure()
                with closing(sqlite3.connect(path)) as db, db:
                    db.execute("PRAGMA user_version=3")
                    db.execute("UPDATE binding SET schema_id='blood.m1.3'")
                with self.assertRaisesRegex(Violation, "^publication-membership$"):
                    Publication(t).measure()

    def test_catalog_and_physical_admission(self):
        with blood_trial() as t:
            path = blood_example(t)
            self.assertEqual(path.stat().st_size, 29*8192)
            self.mutations(path, lambda: Publication(t).measure(), "publication-membership", [
                ("PRAGMA application_id=0",), ("PRAGMA user_version=2",),
                ("UPDATE binding SET schema_id='blood.m1.2'",),
                ("ALTER TABLE attempts ADD COLUMN diagnostic BLOB",),
                ("CREATE TRIGGER extra AFTER INSERT ON work BEGIN SELECT 1; END",),
                ("INSERT INTO authority VALUES(1,'IDLE',0,NULL)",),
            ])
            original = path.read_bytes()
            with closing(sqlite3.connect(path)) as db, db:
                db.execute("DROP INDEX eligible")
                db.execute("CREATE INDEX eligible ON work(app,revision,kind,run,due)")
            with self.assertRaisesRegex(Violation, "^publication-membership$"):
                Publication(t).measure()
            path.write_bytes(original)
            admit_example(t, path)
            snapshot = t.history.anchor
            self.mutations(path, lambda: Publication(t).measure(True, snapshot), "publication-membership", [
                ("UPDATE acquisitions SET release_id=NULL",),
                ("UPDATE events SET body=body||' '",),
                ("UPDATE receipts SET request='{}'",),
                ("UPDATE receipts SET admission_id=?", "d"*64),
                ("UPDATE invocations SET input='{}'",),
                ("UPDATE plans SET definition='{}'",),
                ("UPDATE work SET target='other'",),
                ("UPDATE cursors SET ordinal=1",),
            ])
            changed = deepcopy(snapshot)
            changed["runs"][0]["receipt"]["admissionSessionDigest"] = "0"*64
            with self.assertRaisesRegex(Violation, "^publication-membership$"):
                Publication(t).measure(True, changed)

    def test_single_committed_capture_after_unlink(self):
        with blood_trial() as t:
            path, snapshot, raw = blood_execution(t)

            def check():
                check_store(t, snapshot, capture=raw)

            # Death may separate unlink(frames) from rmdir(attempt).
            attempt = t.observer.apps[0].scratch.parent
            attempt.mkdir()
            with patch.object(sqlite3, "connect", wraps=sqlite3.connect) as connect:
                check()
                self.assertTrue(connect.called)
                self.assertTrue(all(call.args == (":memory:",) for call in connect.call_args_list))
            attempt.rmdir()
            self.mutations(path, check, "release-capture", [
                ("INSERT INTO settlements SELECT run,'second',transcript,exit,start_digest,frames_digest,"
                 "terminal_digest,raw_digest FROM settlements",),
                ("UPDATE settlements SET transcript=?,raw_digest=?", raw[:-1], sha(raw[:-1])),
                ("UPDATE settlements SET exit=NULL",),
                ("UPDATE attempts SET settlement=NULL",),
                ("UPDATE attempts SET settlement=json_set(settlement,'$.leaderExitCode',1)",),
                ("UPDATE settlements SET start_digest=terminal_digest",),
                ("UPDATE settlements SET frames_digest=terminal_digest",),
                ("UPDATE attempts SET start=start||' '",),
                ("UPDATE attempts SET fence=fence_digest",),
                ("UPDATE events SET rowid=9 WHERE seq=2",),
                ("UPDATE events SET seal=substr(seal,1,64) WHERE seq=4",),
                ("UPDATE acquisitions SET release_id=? WHERE epoch=1", "e"*64),
                ("UPDATE outputs SET value=CAST(? AS TEXT)", raw),
                ("UPDATE timers SET due=due+1",), ("UPDATE work SET head=3",),
            ])
            for name in ("guard/copy", "capture", "blood.sqlite3-journal"):
                with self.subTest(name=name):
                    extra = t.root / name
                    create(extra, raw)
                    before = contents(t.root)
                    with self.assertRaisesRegex(Violation, "^release-capture$"):
                        check()
                    self.assertEqual(contents(t.root), before)
                    extra.unlink()

    def test_same_bytes_replaced_before_first_execution_sample(self):
        with blood_trial() as t:
            path, snapshot, raw = blood_execution(t)
            replacement = t.base / "replacement"
            create(replacement, path.read_bytes())
            os.replace(replacement, path)
            with self.assertRaisesRegex(Violation, "^release-capture$"):
                check_store(t, snapshot, capture=raw)

    def test_committed_effects_and_live_spool_through_drain(self):
        for name in ("effect-request", "effect-request-failed"):
            with self.subTest(name=name), blood_trial(name) as t:
                path, snapshot, raw = blood_execution(t)
                app, = t.observer.apps
                directory = app.scratch.parent
                directory.mkdir()
                frames = directory / "frames"
                create(frames, raw)
                guards = retained(t, frames)
                if name == "effect-request":
                    os.setxattr(frames, "user.wharfie.guard", canonical(guard_receipt(app, raw, rejected=True)))
                else:
                    receipt = directory / "positive.exit"
                    create(receipt, canonical(dict(leaderExitCode=0, groupExited=True, stdoutEnded=True)))
                    guards.update(retained(t, receipt))

                def check():
                    check_store(t, snapshot, guard_files=guards)

                self.mutations(path, check, "effect-record", [
                    ("CREATE TABLE effects(id TEXT)",),
                    ("UPDATE receipts SET request='effect-request'",),
                    ("UPDATE acquisitions SET drain_id='effect-1' WHERE epoch=2",),
                    ("UPDATE attempts SET start=CAST(? AS TEXT)", raw),
                    ("UPDATE attempts SET settlement='{}'",),
                    ("INSERT INTO settlements SELECT run,attempt,?,NULL,'','','','' FROM attempts", raw),
                    ("INSERT INTO outputs VALUES('hidden','effect-1',0,'{}','')",),
                    ("UPDATE events SET seal=replace(seal,substr(seal,66),'effect-1') WHERE seq=4",),
                ])
                app.scratch.mkdir()
                with self.assertRaisesRegex(Violation, "^effect-record$"):
                    check()
                app.scratch.rmdir()
                # A byte-identical unobserved replacement must not inherit the exception.
                frames.unlink()
                create(frames, raw)
                with self.assertRaisesRegex(Violation, "^effect-record$"):
                    check()
                frames.unlink()
                if name == "effect-request-failed":
                    receipt.unlink()
                directory.rmdir()
                check()
                with closing(sqlite3.connect(path)) as db, db:
                    db.execute("UPDATE authority SET state='IDLE',session=NULL")
                    db.execute("UPDATE acquisitions SET drain_id=?,release_id=? WHERE epoch=2", ("c"*64, "d"*64))
                snapshot["authority"].update(state="IDLE", sessionDigest=None)
                self.mutations(path, check, "effect-record", [
                    ("UPDATE acquisitions SET drain_id=NULL WHERE epoch=2",),
                    ("UPDATE receipts SET caller='effect-1'",),
                ])

    def test_physical_exit_including_withheld_confirmation(self):
        with blood_trial() as t:
            _, _, raw = blood_execution(t)
            app, = t.observer.apps
            path = app.scratch.parent / "frames"
            path.parent.mkdir()
            create(path, raw)
            fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
            t.observer.retained.append(fd)
            self.assertFalse(attached_exit(fd, app, raw))
            for withheld in (False, True):
                facts = guard_receipt(app, raw, withheld=withheld)
                os.setxattr(path, "user.wharfie.guard", canonical(facts))
                self.assertTrue(attached_exit(fd, app, raw, withheld=withheld))
                with self.assertRaisesRegex(Violation, "^guard-exit-evidence$"):
                    attached_exit(fd, app, raw, withheld=not withheld)
            for key, value in (("pid", 315), ("status", False), ("empty", False), ("truncated", True),
                               ("sent", 1), ("received", 0), ("sha256", "0"*64), ("groupExited", False),
                               ("stdoutEnded", False), ("groupAt", "0"), ("eof", 1), ("eligible", True),
                               ("grantUpper", "0"), ("directResult", False), ("direct", "1"),
                               ("terminalFrom", "10000000000000004"), ("terminalSeen", "0"),
                               ("detected", "1"), ("shutdownBy", "10000000000000005")):
                with self.subTest(key=key):
                    os.setxattr(path, "user.wharfie.guard", canonical(dict(facts, **{key: value})))
                    with self.assertRaisesRegex(Violation, "^guard-exit-evidence$"):
                        attached_exit(fd, app, raw, withheld=True)
            os.setxattr(path, "user.wharfie.guard", canonical(facts))
            path.write_bytes(raw[:-1] + b"!")
            with self.assertRaisesRegex(Violation, "^guard-exit-evidence$"):
                attached_exit(fd, app, raw, withheld=True)


if __name__ == "__main__":
    os.umask(0o077)
    handler = Path(sys.argv.pop())
    toolchain = subprocess.check_output(["go", "version", "-m", handler], text=True, timeout=10)
    options = argparse.Namespace(handler=handler, go=toolchain.splitlines()[0].split()[-1])
    unittest.main()
