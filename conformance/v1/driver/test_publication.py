"""Linux judge controls. All stores, including the SQLite examples, are disposable."""
import argparse
from contextlib import closing
import fcntl
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from boundaries import admission, healthy_layout
from contract import TRIALS, Violation, canonical, decoded, sha
from processes import until
from publication import Publication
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


def sqlite_example(t):
    """Minimal test tables for physical roles and binding rows, never an engine input."""
    rust = t.build.engine == "rust"
    directory = t.root
    if rust:
        directory = t.root / "portable-rust"
        (directory / "attempts").mkdir(parents=True)
    path = directory / ("ledger" if rust else "blood.sqlite3")
    with closing(sqlite3.connect(path)) as db:
        db.execute("PRAGMA page_size=4096")
        db.execute("PRAGMA auto_vacuum=NONE")
        if rust:
            db.executescript("""
                PRAGMA application_id=1464881744;
                PRAGMA user_version=102;
                CREATE TABLE binding(slot,identity);
                CREATE TABLE authority(slot,revision,epoch,mode,owner,session);
                CREATE TABLE runs(name PRIMARY KEY);
                CREATE TABLE events(name,seq,epoch,event,PRIMARY KEY(name,seq));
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
        else:
            db.executescript("""
                PRAGMA application_id=1464222257;
                PRAGMA user_version=1;
                CREATE TABLE binding(engine,app,revision,schema_id,phase);
                CREATE TABLE authority(slot INTEGER PRIMARY KEY,state,epoch,session);
                CREATE TABLE runs(run PRIMARY KEY,app,revision,head);
                CREATE TABLE events(run,seq,epoch,kind,body,PRIMARY KEY(run,seq));
                CREATE TABLE acquisitions(epoch INTEGER PRIMARY KEY,session UNIQUE);
                CREATE TABLE plans(run PRIMARY KEY);
                CREATE TABLE receipts(run PRIMARY KEY,name UNIQUE);
                CREATE TABLE cursors(run PRIMARY KEY);
                CREATE TABLE invocations(run PRIMARY KEY);
                CREATE TABLE work(run PRIMARY KEY);
                CREATE INDEX eligible ON work(run);
            """)
            db.execute("INSERT INTO binding VALUES('blood',?,?,'blood.m1.1','READY')",
                       (t.ids.app, t.ids.revision))
        db.commit()
    return path


def admit_example(t, path):
    body = dict(name=t.ids.name, workflowId="check", planId=t.ids.plan, caller=dict(metadata={}),
                input=dict(path=str(t.path)))
    with closing(sqlite3.connect(path)) as db:
        if t.build.engine == "blood":
            db.execute("INSERT INTO runs VALUES(?,?,?,1)", (t.ids.run, t.ids.app, t.ids.revision))
            db.execute("INSERT INTO authority VALUES(1,'IDLE',1,NULL)")
            db.execute("INSERT INTO acquisitions VALUES(1,'session')")
            db.execute("INSERT INTO receipts VALUES(?,?)", (t.ids.run, t.ids.name))
            for name in ("plans", "cursors", "invocations", "work"):
                db.execute(f"INSERT INTO {name} VALUES(?)", (t.ids.run,))
            db.execute("INSERT INTO events VALUES(?,1,1,'ADMITTED',?)",
                       (t.ids.run, canonical(body).decode()))
        else:
            for name in ("runs", "pending", "projections"):
                db.execute(f"INSERT INTO {name} VALUES(?)", (t.ids.name,))
            db.execute("UPDATE authority SET epoch=1")
            event = canonical(dict(type="ADMITTED", body=body)).decode()
            db.execute("INSERT INTO events VALUES(?,1,1,?)", (t.ids.name, event))
        db.commit()


class NativeMembership(unittest.TestCase):
    def test_matching_publication_then_in_place_admission(self):
        for blood in (True, False):
            with self.subTest(blood=blood), peer(options, combined=blood) as cfg:
                cfg.schema = "blood.m1.1" if blood else "rust-portable-1"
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
                cfg.schema = "blood.m1.1" if blood else "rust-portable-1"
                with fresh(cfg, "root-01", "after-publication") as t:
                    path = sqlite_example(t)
                    shape = Publication(t).measure()
                    extra = path.with_name(path.name + "-journal")
                    create(extra, path.read_bytes())
                    with self.assertRaisesRegex(Violation, "^publication-membership$"):
                        Publication(t).measure()
                    extra.unlink()
                    with closing(sqlite3.connect(path)) as db:
                        db.execute("INSERT INTO receipts VALUES('orphan','other')" if blood else
                                   "INSERT INTO pending VALUES('orphan')")
                        db.commit()
                        with self.assertRaisesRegex(Violation, "^publication-membership$"):
                            Publication(t).measure()
                        db.execute("DELETE FROM receipts" if blood else "DELETE FROM pending")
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
            for schema in ("future-1", "blood.m1.1"):
                cfg.schema = schema
                with self.subTest(schema=schema), self.assertRaisesRegex(Violation, "^publication-unqualified$"):
                    list(root_checks(cfg))


if __name__ == "__main__":
    os.umask(0o077)
    handler = Path(sys.argv.pop())
    toolchain = subprocess.check_output(["go", "version", "-m", handler], text=True, timeout=10)
    options = argparse.Namespace(handler=handler, go=toolchain.splitlines()[0].split()[-1])
    unittest.main()
