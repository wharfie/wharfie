"""Closed trees in private Linux workspaces. No database opens by pathname."""

from contextlib import contextmanager
from dataclasses import dataclass
import fcntl
import hashlib
import os
from pathlib import Path
import stat
import struct


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def absolute(value):
    path = Path(value)
    require(path.anchor == "/" and ".." not in path.parts and str(path) == os.fspath(value),
            "expected a canonical absolute path")
    return path


FLAGS = os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK


@contextmanager
def directory(path):
    # O_NOFOLLOW on the final component alone would still accept an aliased parent.
    flags = FLAGS | os.O_DIRECTORY | os.O_RDONLY
    fd = os.open("/", flags)
    try:
        for part in absolute(path).parts[1:]:
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        info = os.fstat(fd)
        require(info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o700,
                "expected a private directory")
        yield fd
    finally:
        os.close(fd)


def create(path, excluded=()):
    path = absolute(path)
    with directory(path.parent) as parent:
        info = os.fstat(parent)
        require((info.st_dev, info.st_ino) not in excluded, "nested fixture output")
        os.mkdir(path.name, 0o700, dir_fd=parent)


def stamp(info):
    # Reading can change atime. Include ctime to catch even byte-identical swaps.
    return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_nlink,
            info.st_size, info.st_mtime_ns, info.st_ctime_ns)


@dataclass
class Tree:
    files: dict
    stamps: dict

    @property
    def inodes(self):
        return {s[:2] for s in self.stamps.values()}

    @property
    def members(self):
        # Same shape as #491 trial.contents, including empty directories.
        return {name: (self.stamps[name][2], None if raw is None else sha(raw))
                for name, raw in self.files.items()}

    def evidence(self):
        return {name: dict(mode=mode, bytes=None if digest is None else len(self.files[name]),
                           sha256=digest) for name, (mode, digest) in self.members.items()}


def _open_files():
    # F_GETLK ignores our own POSIX locks. Even closing a second descriptor
    # for the same inode releases them. Check before open in the serial gate.
    # The driver's O_PATH pins cannot hold a record lock or access the data.
    opened = set()
    with os.scandir("/proc/self/fd") as entries:
        for entry in entries:
            fd = int(entry.name)
            info = os.fstat(fd)
            if stat.S_ISREG(info.st_mode) and not (fcntl.fcntl(fd, fcntl.F_GETFL) & os.O_PATH):
                opened.add((info.st_dev, info.st_ino))
    return opened


def capture(path):
    opened = _open_files()
    tree = Tree({}, {})
    remaining = 16 * 1024 * 1024

    def visit(fd, name, depth):
        nonlocal remaining
        info = os.fstat(fd)
        require(depth <= 10 and len(tree.stamps) < 96, "fixture membership limit")
        require((info.st_dev, info.st_ino) not in tree.inodes, "shared inode")
        tree.stamps[name] = stamp(info)
        folder = stat.S_ISDIR(info.st_mode)
        require(info.st_uid == os.geteuid()
                and stat.S_IMODE(info.st_mode) == (0o700 if folder else 0o600),
                "non-private fixture member")
        if folder:
            if name:
                tree.files[name] = None
            for part in sorted(os.listdir(fd)):
                before = os.stat(part, dir_fd=fd, follow_symlinks=False)
                require(stat.S_ISDIR(before.st_mode) or stat.S_ISREG(before.st_mode),
                        "unexpected file type")
                require((before.st_dev, before.st_ino) not in opened, "open fixture member")
                child = os.open(part, FLAGS | os.O_RDONLY, dir_fd=fd)
                try:
                    require(stamp(before) == stamp(os.fstat(child)), "member replaced")
                    visit(child, f"{name}/{part}" if name else part, depth + 1)
                finally:
                    os.close(child)
        else:
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "shared file")
            # Linux x86-64 struct flock. Query for conflicting readers and
            # writers without taking a lock or invoking SQLite recovery.
            query = struct.pack("hhqqi4x", fcntl.F_WRLCK, os.SEEK_SET, 0, 0, 0)
            lock = fcntl.fcntl(fd, fcntl.F_GETLK, query)
            require(struct.unpack_from("h", lock)[0] == fcntl.F_UNLCK, "live store lock")
            remaining -= info.st_size
            require(remaining >= 0, "fixture byte limit")
            with os.fdopen(fd, "rb", closefd=False) as stream:
                raw = stream.read(info.st_size + 1)
            require(len(raw) == info.st_size, "short fixture read")
            tree.files[name] = raw
        require(stamp(os.fstat(fd)) == tree.stamps[name], "unstable member")

    with directory(path) as root:
        visit(root, "", 0)
    return tree


def materialize(path, files):
    """From measured bytes only; never copy by reopening a source path."""
    create(path)
    for name, raw in sorted(files.items()):
        require(name and all(p not in ("", ".", "..") for p in name.split("/")), "member path")
        target = path / name
        if raw is None:
            create(target)
        else:
            with directory(target.parent) as parent:
                fd = os.open(target.name, FLAGS | os.O_CREAT | os.O_EXCL | os.O_WRONLY,
                             0o600, dir_fd=parent)
                with os.fdopen(fd, "wb") as stream:
                    stream.write(raw)
    result = capture(path)
    require(result.files == files, "copy differs")
    return result
