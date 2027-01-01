"""Hosted consistency checks on the local candidate. No engine or SDK."""

import re
import subprocess
from hashlib import sha256

from bounds import check_inputs, check_snapshot, check_successors
from codec import decode, require
from envelopes import check_envelopes
from identities import LOCAL, M1, check_ids
from locks import check_locks
from operations import check_operations
from proofs import check_proofs
from receipts import check_receipts
from values import check_descriptor
from wire import check_wire


# Independent whole-commit snapshot in Actions run 53168206096, 7fe906f8.
M1_DIGEST = "10cf703941896add1118efe13fe181c6b1f3f453217678dce000d8978cf7e3fb"


def digest(files):
    h = sha256()
    for name in sorted(files, key=str.encode):
        data = (M1 / name).read_bytes()
        h.update(name.encode() + b"\0" + str(len(data)).encode() + b"\0" + data)
    return h.hexdigest()


def inventory():
    registry = decode((M1 / "profiles.json").read_bytes())
    local = registry["profiles"]["local.v1"]
    require(local["requires"] == "m1.timer.v1", "parent")
    rows = re.findall(r"^\| `([\w-]+-02)` \| ([^|]+) \| ([^|]+) \| `([\w-]+)`: (.+) \|$",
                      (LOCAL / "register.md").read_text(), re.M)
    require([row[0] for row in rows] == local["blockedBy"] and len(rows) == 27, "register")
    require(len({row[3] for row in rows}) == len(rows), "named-assertions")
    tracked = subprocess.check_output(["git", "ls-files", "-z", "--", "vectors", "local"], cwd=M1)
    paths = set(tracked.decode().rstrip("\0").split("\0"))
    first = set(registry["suiteFiles"]) | {p for p in paths if p.startswith("vectors/")}
    require(len(first) == 30 and digest(first) == M1_DIGEST, "m1-pin")
    bundle = first | paths
    for name in ("README", "register", "profile", "operator", "interruption", "limits"):
        require(f"local/{name}.md" in paths, "membership")
    print(f"{len(rows)} blocker pairs (/accept + /reject); fixture controls only")
    print(f"M1 SHA-256 ({len(first)} files): {M1_DIGEST}")
    print(f"Local SHA-256 ({len(bundle)} files): {digest(bundle)}")


if __name__ == "__main__":
    inventory()
    ids = check_ids()
    print("13 M1 and 14 local ID/preimage rows verified")
    for label, check, args in [
        ("target-free source, dependencies, runtime and loader locks", check_locks, ()),
        ("strict raw values and depth in encoded envelopes", check_envelopes, (ids,)),
        ("descriptor and staged sizes", check_descriptor, ()),
        ("operator replay and disclosure", check_receipts, (ids,)),
        ("operator precedence, history, authority and dispatch", check_operations, (ids,)),
        ("raw stdout vs canonical logs", check_wire, (ids,)),
        ("selected request, signal, result and time", check_inputs, ()),
        ("successor failure facts", check_successors, ()),
        ("interruption order, framed evidence and sink outcomes", check_proofs, (ids,)),
        ("whole rendered snapshot", check_snapshot, (ids,)),
    ]:
        check(*args)
        print(f"PASS: {label}")
