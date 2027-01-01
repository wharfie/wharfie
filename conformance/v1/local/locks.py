"""Check a sealed, target-free fixture against the independent input inventory."""

from hashlib import sha256

from codec import canonical, decode, rejects, require
from identities import LOCAL, chain


def digest(data):
    return sha256(data).hexdigest()


def entry(path, data):
    return dict(path=path, bytes=len(data), sha256=digest(data))


def verify(raw, role, policy, files):
    lock = decode(raw)
    require(canonical(lock) == raw, "lock-bytes")
    paths = [e["path"] for e in lock["entries"]]
    require(all("\\" not in p and "\0" not in p and not {"", ".", ".."}.intersection(p.split("/"))
                for p in paths), "lock-path")
    require(paths == sorted(set(paths), key=str.encode), "path-order")
    require(set(paths) == files.keys(), "closure")
    expected = dict(schemaVersion=1, role=role, policy=digest(policy),
                    entries=[entry(path, files[path]) for path in paths])
    require(canonical(expected) == raw, "lock-link")
    return digest(raw)


def check_locks():
    # One policy for the four fixture roles. The file LF is a record delimiter.
    policy = canonical(dict(schemaVersion=1, kind="paper.fixture.policy", interpretation="utf8-lf",
                            entry="main", assets=["text/\ue000", "text/\U00010000"],
                            dependencies=[], generator=None, runtime="guard", loader="bootstrap",
                            protocolVersion=1))
    require((LOCAL / "policy.raw").read_bytes() == policy + b"\n", "policy-bytes")
    # Deliberately supplied out of path order. These are literal file bytes,
    # not paths opened or resolved by the checker.
    inventory = {
        "source": {"text/\U00010000": b"bravo\n", "text/\ue000": b"alpha\n", "main": b"source\n"},
        "dependencies": {},
        "runtime": {"guard": b"runtime\n"},
        "loader": {"bootstrap": b"loader\n"},
    }
    descriptor = decode((LOCAL / "descriptor.raw").read_bytes())
    records = (LOCAL / "locks.raw").read_bytes().split(b"\n")
    require(len(records) == len(inventory) + 1 and records[-1] == b"", "lock-inventory")
    for (role, files), record in zip(inventory.items(), records[:-1], strict=True):
        expected, raw = record.split(b" ", 1)
        descriptor["inputs"][role] = verify(raw, role, policy, files)
        require(descriptor["inputs"][role] == expected.decode("ascii"), "lock-digest")
        lock = decode(raw)
        rows = lock["entries"]
        rejects("lock-bytes", verify, raw + b"\n", role, policy, files)
        rejects("lock-link", verify, raw, role, policy + b"\n", files)
        rejects("lock-link", verify, canonical(dict(lock, target="linux")), role, policy, files)
        if role == "source":
            require([e["path"] for e in rows] == ["main", "text/\ue000", "text/\U00010000"],
                    "utf8-paths")
            utf16 = sorted(rows, key=lambda e: e["path"].encode("utf-16-be"))
            require(utf16 == [rows[0], rows[2], rows[1]], "opposite-order")
            for reason, altered in [
                ("path-order", utf16), ("path-order", rows + rows[-1:]), ("closure", rows[:-1]),
                ("lock-path", [dict(rows[0], path="../main"), *rows[1:]]),
                ("lock-link", [dict(rows[0], bytes=6), *rows[1:]]),
            ]:
                rejects(reason, verify, canonical(dict(lock, entries=altered)), role, policy, files)
            rejects("lock-link", verify, raw, role, policy, {**files, "text/\ue000": b"bravo\n"})
            rejects("closure", verify, raw, role, policy, dict(files, hidden=b"extra\n"))
    sealed = chain(descriptor, "publish", "print", "single")
    require(sealed[0][0]["id"] == "wrv1_Fh3VBT0Hzffz1wS5fDxYJGP9jgps6Uvp-pdQ6ND7-PM"
            and sealed[1][0]["id"] == "wfp_eFSM30RwRKD10mT7hT2C5obuFS6zYKp7pqiuoIN8NDQ",
            "sealed-identities")
