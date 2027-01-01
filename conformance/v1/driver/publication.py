"""Private membership at the empty binding and offline READY cuts only."""
from contextlib import closing
import fcntl
import os
import re
import sqlite3
import stat

import blood_facts
from blood_facts import BLOOD
from contract import CALLER, MIB, Violation, decoded, require, same, sha
from oracle import History
from trial import HISTORY, auth, contents, layout


MEMBERS = "publication-membership"
RUST = "rust-portable-1"
RUST_VERSION = 103
PEER = "peer-1"

# Exact roles for these private versions. No attempts, open transactions
# or reporter scratch exist at either of the sampled transitions.
DATABASE = {RUST: "portable-rust/ledger", BLOOD: blood_facts.DATABASE, PEER: "peer"}
MARKER = "portable-rust/binding"
DIRECTORIES = {"portable-rust", "portable-rust/attempts"}
TABLES = {"binding", "authority", "runs", "events", "destination", "pending", "deliveries",
          "writers", "cancellations", "drain_requests", "worker_releases", "projections"}
INDEXES = {"pending_by_phase", "held_writer", "uncertain_attempts"}
# Every listed table contains exactly one row; the rest must be empty.
PUBLISHED = {"binding", "authority"}
READY = PUBLISHED | {"runs", "events", "pending", "projections"}


def supported(build):
    require((build.engine, build.schema) in {
        ("rust", RUST), ("blood", BLOOD), ("rust", PEER), ("blood", PEER)
    }, "publication-unqualified")
    if build.schema != PEER:
        require(hasattr(sqlite3.Connection, "deserialize"), "publication-unqualified")
    if build.schema == BLOOD:
        require(sqlite3.sqlite_version_info >= (3, 37, 0) and hasattr(sqlite3.Connection, "serialize")
                and hasattr(sqlite3.Connection, "setlimit"), "publication-unqualified")


def rust_admission(raw, store, rule):
    private = decoded(raw.encode())
    require(type(private) is dict and set(private) == {"action", "session", "nonce", "store"}
            and private["action"] == "Admit"
            and all(type(private[k]) is str and re.fullmatch("[0-9a-f]{32}", private[k])
                    for k in ("session", "nonce"))
            and private["session"] != private["nonce"], rule)
    same(private["store"], store, rule)
    return sha(private["session"].encode())


def sqlite_binding(image, marker, trial, ready):
    """Use only a detached image. Never open the subject through SQLite."""
    ids, store = trial.ids, trial.history.store
    schema = store["schema"]
    require(schema == trial.build.schema, MEMBERS)
    if schema == BLOOD:
        return blood_facts.binding(trial, image, ready, MEMBERS)
    require(schema == RUST, MEMBERS)
    require(image[:16] == b"SQLite format 3\0" and image[18:20] == b"\1\1", MEMBERS)
    size = int.from_bytes(image[16:18])
    pages = int.from_bytes(image[28:32])
    require(len(image) == pages * (65536 if size == 1 else size), MEMBERS)
    with closing(sqlite3.connect(":memory:")) as db:
        db.deserialize(image)
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA query_only=ON")
        versions = (db.execute("PRAGMA application_id").fetchone()[0],
                    db.execute("PRAGMA user_version").fetchone()[0])
        catalog = db.execute("SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL "
                             "ORDER BY type,name").fetchall()
        expected = {("table", name) for name in TABLES}
        expected.update(("index", name) for name in INDEXES)
        require({(kind, name) for kind, name, _ in catalog} == expected, MEMBERS)
        populated = READY if ready else PUBLISHED
        for name in TABLES:
            count, = db.execute(f"SELECT count(*) FROM {name}").fetchone()
            require(count == int(name in populated), MEMBERS)
        require(versions == (1464881744, RUST_VERSION), MEMBERS)
        digest = sha(b"\0".join(sql.encode() for _, _, sql in catalog))
        same(decoded(marker), dict(identity=store, schemaDigest=digest, state="ready"), MEMBERS)
        slot, identity = db.execute("SELECT slot,identity FROM binding").fetchone()
        require(slot == 1, MEMBERS)
        same(decoded(identity.encode()), store, MEMBERS)
        require(db.execute("SELECT slot,revision,epoch,mode,owner,session FROM authority").fetchone()
                == (1, ids.revision, int(ready), "IDLE", None, None), MEMBERS)
        if ready:
            require(db.execute("SELECT name FROM runs").fetchone() == (ids.name,), MEMBERS)
            row = db.execute("SELECT name,seq,epoch,event,private FROM events").fetchone()
            rust_admission(row[4], store, MEMBERS)
            event = decoded(row[3].encode())
            require(row[:3] == (ids.name, 1, 1) and event["type"] == "ADMITTED", MEMBERS)
            same(event["body"], dict(name=ids.name, workflowId="check", planId=ids.plan, caller=CALLER,
                                     input=dict(path=str(trial.path))), MEMBERS)


class Publication:
    """Pin the actual root before launch and each durable member on first sight."""

    def __init__(self, trial):
        supported(trial.build)
        self.t = trial
        self.fd = os.open(trial.root, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        trial.observer.retained.append(self.fd)
        self.info = os.fstat(self.fd)
        self.pins = {}
        self.published = self.admitted = None
        self.peer = None
        self.blood_admission = self.blood_seal = None

    def same_root(self):
        current = self.t.root.lstat()
        require(os.path.samestat(self.info, current) and current.st_uid == os.geteuid()
                and stat.S_IMODE(current.st_mode) == 0o700, "root-lock")

    def unlocked(self):
        # This is a different open file description from the submitter,
        # even if it locked the directory through an alias or a second fd.
        self.same_root()
        try:
            fcntl.flock(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Violation("admission-root-lock") from None
        fcntl.flock(self.fd, fcntl.LOCK_UN)
        self.t.note("admission-root-unlocked")

    def key(self, name, ready):
        # Peer commits by atomic replacement; the native databases advance in place.
        return name, ready and self.t.build.schema == PEER

    def pin(self, name, ready):
        # Keep O_PATH references to exclude inode reuse.
        key = self.key(name, ready)
        if key not in self.pins:
            fd = os.open(name, os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=self.fd)
            self.t.observer.retained.append(fd)
            self.pins[key] = fd
        pinned = os.fstat(self.pins[key])
        info = os.stat(name, dir_fd=self.fd, follow_symlinks=False)
        require(os.path.samestat(info, pinned) and info.st_uid == os.geteuid()
                and not info.st_mode & 0o077, MEMBERS)
        return info

    def members(self, ready):
        self.same_root()
        t = self.t
        schema = t.build.schema
        database = DATABASE[schema]
        files = contents(t.root)
        folders = DIRECTORIES if schema == RUST else set()
        require(files.keys() == folders | {database} | ({MARKER} if schema == RUST else set()), MEMBERS)
        for name, (mode, digest) in files.items():
            info = self.pin(name, ready)
            require(info.st_mode == mode, MEMBERS)
            if name in folders:
                require(mode == (stat.S_IFDIR | 0o700) and digest is None, MEMBERS)
            else:
                require(stat.S_ISREG(mode) and info.st_nlink == 1, MEMBERS)
                if schema != RUST:
                    require(stat.S_IMODE(mode) == 0o600, MEMBERS)
        return files

    def read(self, files, name, ready):
        fd = self.pins[self.key(name, ready)]
        size = os.fstat(fd).st_size
        require(0 < size <= (4096 if name == MARKER else 512*MIB), MEMBERS)
        with open(f"/proc/self/fd/{fd}", "rb") as stream:
            data = stream.read(size + 1)
        require(len(data) == size and sha(data) == files[name][1], MEMBERS)
        return data

    def measure(self, ready=False, snapshot=None):
        t = self.t
        schema = t.build.schema
        files = self.members(ready)

        previous = self.admitted if ready else self.published
        if previous is None:
            try:
                image = self.read(files, DATABASE[schema], ready)
                if schema != PEER:
                    marker = self.read(files, MARKER, ready) if schema == RUST else None
                    self.blood_admission = sqlite_binding(image, marker, t, ready)
                elif ready:
                    self.peer = decoded(image)
                    history = History(t.ids, t.path, t.build.engine, PEER)
                    history.check(self.peer, auth(1, "IDLE"), HISTORY[:1], [1])
                else:
                    empty = dict(observationVersion=1, store=t.history.store, authority=None,
                                 runs=[], work=[], holds=[])
                    same(decoded(image), empty, MEMBERS)
            except (sqlite3.Error, Violation, ValueError, TypeError, KeyError, IndexError, AttributeError):
                raise Violation(MEMBERS) from None
            if ready:
                if self.published is not None and schema == RUST:
                    require(files[MARKER] == self.published[MARKER], MEMBERS)
                self.admitted = files
            else:
                self.published = files
        else:
            require(files == previous, "publication-changed")
        if snapshot is not None and schema == PEER:
            same(self.peer, snapshot, MEMBERS)
        if snapshot is not None and schema == BLOOD and ready:
            blood_facts.compare_admission(self.blood_admission, snapshot, MEMBERS)
        return layout(files)
