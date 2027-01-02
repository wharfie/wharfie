"""Private membership at the empty binding and offline READY cuts only."""
import fcntl
import os
import sqlite3
import stat

import blood_facts
import rust_facts
from blood_facts import BLOOD
from contract import MIB, Violation, decoded, require, same, sha
from oracle import History
from rust_facts import DIRECTORIES, MARKER, RUST
from trial import HISTORY, auth, contents, layout


MEMBERS = "publication-membership"
PEER = "peer-1"

# Exact roles for these private versions. No attempts, open transactions
# or reporter scratch exist at either of the sampled transitions.
DATABASE = {RUST: rust_facts.DATABASE, BLOOD: blood_facts.DATABASE, PEER: "peer"}


def supported(build):
    require((build.engine, build.schema) in {
        ("rust", RUST), ("blood", BLOOD), ("rust", PEER), ("blood", PEER)
    }, "publication-unqualified")
    if build.schema != PEER:
        require(sqlite3.sqlite_version_info >= (3, 37, 0) and hasattr(sqlite3.Connection, "deserialize")
                and hasattr(sqlite3.Connection, "setlimit"), "publication-unqualified")
    if build.schema == BLOOD:
        require(hasattr(sqlite3.Connection, "serialize"), "publication-unqualified")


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
        self.physical = None  # the peer's or Rust's own Observation 1 at READY
        self.blood_admission = self.blood_seal = None
        self.rust_admission = self.rust_seal = None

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
        files = contents(self.t.root)
        self.check_members(files, ready)
        return files

    def check_members(self, files, ready):
        schema = self.t.build.schema
        database = DATABASE[schema]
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
                require(schema == t.history.store["schema"], MEMBERS)
                if schema == RUST:
                    marker = self.read(files, MARKER, ready)
                    if ready:
                        proof = rust_facts.observe(t, image, marker, "READY", MEMBERS)
                        self.physical, self.rust_admission = proof.snapshot, proof.admission
                    else:
                        rust_facts.published(t, image, marker, MEMBERS)
                elif schema == BLOOD:
                    self.blood_admission = blood_facts.binding(t, image, ready, MEMBERS)
                elif ready:
                    self.physical = decoded(image)
                    history = History(t.ids, t.path, t.build.engine, PEER)
                    history.check(self.physical, auth(1, "IDLE"), HISTORY[:1], [1])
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
        # Repeat this even after an earlier sample that preceded the reader.
        if snapshot is not None and schema == BLOOD and ready:
            blood_facts.compare_admission(self.blood_admission, snapshot, MEMBERS)
        elif snapshot is not None:
            same(self.physical, snapshot, MEMBERS)
        return layout(files)
