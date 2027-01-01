"""Hosted consistency checks on the local candidate. No engine or SDK."""

import os
import re
import subprocess
from hashlib import sha256

from bounds import check_inputs, check_snapshot, check_successors
from codec import decode, require
from envelopes import check_envelopes
from identities import LOCAL, M1, check_ids, check_m1_ids, sample_links
from locks import check_locks
from matrix import check_matrix
from operations import check_observations, check_operations
from peers import check_admission, check_release, check_reporters, check_takeover
from proofs import check_proofs
from receipts import check_consent, check_receipts
from values import check_descriptor
from wire import check_m1_wire, check_wire


# Independent whole-commit snapshot in Actions run 53179873093, db6fcf5b.
CASE_BUNDLE_SHA256 = "fafa8ebb54b82c6684818b66de33d005d9ebd6c37cef503826dda741b0fca6bf"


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
    # One judge name in registry order per proposed blocker, independent
    # of Python's per-recipe Refusal reasons. These are not trial keys.
    assertions = """
        lock-link strict-value root-binding decision-scope receipt-shape confirmed-read
        cursor-work delivery-once log-commit stdout-envelope intent-order deadline-clock
        first-interrupt cancel-evidence relay-once observation-window stopped-group
        first-side-effect exact-envelope successor-atomic writer-hold anchored-proof
        quiescent whole-prefix current-fence durable-readback independent-facts
    """.split()
    require([row[3] for row in rows] == assertions, "named-assertions")
    tracked = subprocess.check_output(["git", "ls-files", "-z", "--", "vectors", "local"], cwd=M1)
    paths = set(tracked.decode().rstrip("\0").split("\0"))
    vectors = {p for p in paths if p.startswith("vectors/")}
    first = set(registry["suiteFiles"]) | vectors
    require(len(registry["suiteFiles"]) == 13 and len(vectors) == 19 and len(first) == 32
            and digest(first) == CASE_BUNDLE_SHA256, "m1-pin")
    parent = registry["profiles"][local["requires"]]
    bundle = first | paths
    for name in ("README", "register", "profile", "operator", "interruption", "limits"):
        require(f"local/{name}.md" in paths, "membership")
    print(f"{len(rows)} blocker pairs (/accept + /reject); fixture controls only")
    print(f"Case bundle SHA-256 ({len(first)} files): {CASE_BUNDLE_SHA256}")
    local_digest = digest(bundle)
    print(f"Local SHA-256 ({len(bundle)} files): {local_digest}")
    # The workflow is outside the measured union. Print the measurement
    # before comparison so a changed draft can be pinned from hosted logs.
    if "LOCAL_FIXTURE_SHA256" in os.environ:
        require(len(bundle) == 63 and local_digest == os.environ["LOCAL_FIXTURE_SHA256"], "local-pin")
        print("PASS: 63-file local fixture pin")
    return registry["engines"], parent, decode((M1 / parent["trialMatrix"]).read_bytes())


if __name__ == "__main__":
    engines, profile, matrix = inventory()
    manifest = decode((M1 / "timer-replay-01.json").read_bytes())
    schedules = decode((M1 / profile["schedules"]).read_bytes())
    m1_ids = check_m1_ids(schedules["probes"]["identity-01"])
    ordinary = sample_links(manifest, "test", "ordinary")
    release = sample_links(manifest, "release", "ordinary")
    ids = check_ids()
    print("13 M1 and 14 local ID/preimage rows verified")
    for label, check, args in [
        ("M1 build cells, judge controls and qualification partition examples", check_matrix,
         (engines, profile, matrix, manifest, schedules)),
        ("M1 both admission winners and mixed-admission", check_admission, (manifest, schedules, ordinary)),
        ("M1 delayed reporter and six isolated stale bindings", check_reporters, (manifest, schedules, ordinary)),
        ("M1 takeover before first pass, loser fenced at unchanged WAITING 4", check_takeover,
         (manifest, schedules, ordinary)),
        ("M1 valid unread release arm vs instrumented capture", check_release, (manifest, release)),
        ("M1 exact consent on missing and completed roots", check_consent,
         (manifest, schedules["probes"]["consent-01"], matrix["cases"]["consent-01"])),
        ("M1 admission, projection mutations, drain refusals and dispatch", check_observations,
         (manifest, schedules)),
        ("M1 framed failures, 16 invalid exchanges including both request suffixes, three mapper faults", check_m1_wire,
         (schedules["probes"]["wire-01"], manifest, m1_ids)),
        ("target-free source, dependencies, runtime and loader locks", check_locks, ()),
        ("four M1 canonical replies, 14 M1 and 15 local raw negatives, trailing documents and envelope depth",
         check_envelopes, (ids, schedules["probes"]["codec-01"])),
        ("descriptor and staged sizes", check_descriptor, ()),
        ("operator replay and disclosure", check_receipts, (ids,)),
        ("operator precedence, history and dispatch stops", check_operations, (ids,)),
        ("first excess log count/bytes before malformed tails; independent stdout limits", check_wire, (ids,)),
        ("selected request, signal, result and time", check_inputs, ()),
        ("successor failure facts, waiting TIMER and restored READY locators", check_successors, ()),
        ("guard handoff and sole writer, bound clocks and order, ordinary request refusal, sink outcomes",
         check_proofs, (ids, schedules["probes"]["wire-01"])),
        ("whole rendered snapshot", check_snapshot, (ids,)),
    ]:
        check(*args)
        print(f"PASS: {label}")
