"""Hosted consistency checks on the local candidate. No engine or SDK."""

import re
import subprocess
from hashlib import sha256

from bounds import check_inputs, check_snapshot, check_successors
from codec import decode, require
from identities import LOCAL, M1, check_ids
from proofs import check_proofs
from receipts import check_receipts
from values import check_descriptor, check_values
from wire import check_wire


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
    # #515 added the trial matrix and three decoder inputs together after
    # the stack point. Never silently drop one when integrating that draft.
    parent = registry["profiles"][local["requires"]]
    matrix = "trialMatrix" in parent
    additions = {"trials.json", "schedules.json", "vectors/escapes.raw",
                 "vectors/reject/bom.raw", "vectors/reject/underflow.raw"}
    require(first & additions == (additions if matrix else set()), "m1-matrix")
    bundle = first | paths
    for name in ("README", "register", "profile", "operator", "interruption", "limits"):
        require(f"local/{name}.md" in paths, "membership")
    print(f"{len(rows)} blocker pairs (/accept + /reject); fixture controls only")
    print(f"M1 SHA-256 ({len(first)} files): {digest(first)}")
    print(f"Local SHA-256 ({len(bundle)} files): {digest(bundle)}")
    return matrix


if __name__ == "__main__":
    matrix = inventory()
    ids = check_ids(matrix)
    print(f"{13 if matrix else 12} M1 and 14 local ID/preimage rows verified")
    for label, check, args in [
        ("codec and depth", check_values, (matrix,)),
        ("descriptor and staged sizes", check_descriptor, ()),
        ("operator replay and disclosure", check_receipts, (ids,)),
        ("raw stdout vs canonical logs", check_wire, (ids,)),
        ("selected request, signal, result and time", check_inputs, ()),
        ("successor failure facts", check_successors, ()),
        ("35 interruption orders and framed cancellation proofs", check_proofs, (ids,)),
        ("whole rendered snapshot", check_snapshot, (ids,)),
    ]:
        check(*args)
        print(f"PASS: {label}")
