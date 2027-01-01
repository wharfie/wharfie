"""Offline black-box controls. All identities and verdicts are synthetic."""

import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


def encode(value):
    return json.dumps(value, separators=(",", ":")).encode() + b"\n"


PAIR = {"buildKind": "test", "profile": "demo", "caseId": "pair",
        "seed": 0, "schedule": ["x", "y"]}
PLAIN = {"buildKind": "release", "profile": "demo", "caseId": "plain",
         "seed": None, "schedule": None}
INVENTORY = {
    "schemaVersion": 1, "kind": "wharfie.qualification.inventory",
    "cases": [
        PAIR | {"mutants": {"bad-a": "demo.a", "bad-b": "demo.b"}},
        PAIR | {"mutants": {}, "schedule": ["y", "x"]},
        PAIR | {"mutants": {}, "seed": 7},
        PAIR | {"mutants": {}, "profile": "other"},
        PAIR | {"mutants": {}, "buildKind": "release"},
        PLAIN | {"mutants": {}},
    ],
}
SCOPE = {
    "candidateSha": "1" * 40, "suiteSha256": "2" * 64, "handlerSha256": "3" * 64,
    "platform": "linux-glibc-x64", "runId": "synthetic.1",
    "inventorySha256": hashlib.sha256(encode(INVENTORY)).hexdigest(),
}
RUST = {"engine": "rust", "revisionId": "wrv1_" + "A" * 43, "toolchainSha256": "4" * 64}
BLOOD = {"engine": "blood", "revisionId": "wrv1_" + "E" * 43, "toolchainSha256": "5" * 64}
BUILDS = [
    RUST | {"buildKind": "test", "artifactSha256": "6" * 64},
    BLOOD | {"buildKind": "test", "artifactSha256": "7" * 64},
    RUST | {"buildKind": "release", "artifactSha256": "8" * 64},
    BLOOD | {"buildKind": "release", "artifactSha256": "9" * 64},
]
CANDIDATE = SCOPE | {"schemaVersion": 1, "kind": "wharfie.qualification.candidate",
                     "builds": BUILDS}


def receipts(test, release):
    passed = SCOPE | {"schemaVersion": 1, "kind": "wharfie.qualification.result",
                      "mutantId": None, "status": "passed", "failedAssertion": None}
    pair = passed | PAIR | test
    mutant = pair | {"status": "assertion-failed"}
    return [
        pair,
        mutant | {"mutantId": "bad-a", "failedAssertion": "demo.a"},
        mutant | {"mutantId": "bad-b", "failedAssertion": "demo.b"},
        pair | {"schedule": ["y", "x"]},
        pair | {"seed": 7},
        pair | {"profile": "other"},
        pair | release,
        passed | PLAIN | release,
    ]


LEFT = receipts(BUILDS[0], BUILDS[2])
RIGHT = receipts(BUILDS[1], BUILDS[3])
ROWS = LEFT + RIGHT


class ComparatorControls(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="PRIVATE-PATH-")
        self.addCleanup(temp.cleanup)
        self.paths = [Path(temp.name) / name for name in ("inventory", "candidate", "results")]

    def check(self, reason=None, *, rows=ROWS, inventory=INVENTORY, candidate=CANDIDATE):
        for path, obj in zip(self.paths, (inventory, candidate)):
            path.write_bytes(obj if isinstance(obj, bytes) else encode(obj))
        self.paths[2].write_bytes(b"".join(
            row if isinstance(row, bytes) else encode(row) for row in rows
        ))
        self.invoke(reason)

    def invoke(self, reason):
        result = subprocess.run(
            [sys.executable, "-I", "-B", "-S", Path(__file__).with_name("compare.py"),
             *self.paths], capture_output=True, timeout=5,
        )
        expected = ((1, b"", f"qualification: {reason}\n".encode()) if reason else
                    (0, b"matched 16 results\n", b""))
        self.assertEqual((result.returncode, result.stdout, result.stderr), expected)

    def test_complete_set_in_independent_orders(self):
        self.check()
        inventory = INVENTORY | {"cases": INVENTORY["cases"][::-1]}
        pin = {"inventorySha256": hashlib.sha256(encode(inventory)).hexdigest()}
        interleaved = [row | pin for pair in zip(RIGHT[::-1], LEFT) for row in pair]
        self.check(rows=interleaved, inventory=inventory,
                   candidate=CANDIDATE | pin | {"builds": BUILDS[::-1]})

    def test_missing_engine_case_or_mutant(self):
        self.check("missing-engine", rows=LEFT)
        self.check("missing-engine", rows=[])
        self.check("missing-case", rows=ROWS[:-1])
        self.check("missing-case", rows=LEFT[1:] + RIGHT[1:])
        self.check("missing-case", rows=ROWS[:1] + ROWS[2:])

    def test_duplicate_extra_and_substituted_engine(self):
        self.check("duplicate-result", rows=ROWS + [LEFT[0]])
        self.check("duplicate-result", rows=LEFT + LEFT)
        self.check("extra-result", rows=[LEFT[0] | {"caseId": "extra"}] + ROWS)
        self.check("substituted-engine", rows=[RIGHT[0] | {"engine": "rust"}] + ROWS[1:])

    def test_one_mixed_receipt_per_candidate_and_build_field(self):
        for name, bad in {
            "candidateSha": "a" * 40, "suiteSha256": "a" * 64,
            "handlerSha256": "a" * 64, "inventorySha256": "a" * 64,
            "platform": "linux-glibc-arm64", "runId": "synthetic.2", "engine": "other",
            "revisionId": "wrv1_" + "I" * 43, "artifactSha256": "a" * 64,
            "toolchainSha256": "a" * 64,
        }.items():
            with self.subTest(field=name):
                self.check("wrong-" + name, rows=[LEFT[0] | {name: bad}] + ROWS[1:])
        self.check("wrong-artifactSha256", rows=[LEFT[0] | {"buildKind": "release"}] + ROWS[1:])

    def test_release_pins_cannot_substitute_for_test_pins(self):
        builds = BUILDS[:2] + [
            BUILDS[2] | {"revisionId": "wrv1_" + "I" * 43, "toolchainSha256": "a" * 64},
            BUILDS[3] | {"revisionId": "wrv1_" + "M" * 43, "toolchainSha256": "b" * 64},
        ]
        candidate = CANDIDATE | {"builds": builds}
        rows = receipts(builds[0], builds[2]) + receipts(builds[1], builds[3])
        self.check(candidate=candidate, rows=rows)
        for name in ("revisionId", "toolchainSha256", "artifactSha256"):
            with self.subTest(field=name):
                changed = rows[0] | {name: builds[2][name]}
                self.check("wrong-" + name, candidate=candidate, rows=[changed] + rows[1:])

    def test_digests_reused_across_roles_even_with_matching_results(self):
        for key, other in (("suiteSha256", SCOPE["inventorySha256"]),
                           ("suiteSha256", SCOPE["handlerSha256"]),
                           ("handlerSha256", SCOPE["inventorySha256"]),
                           ("suiteSha256", RUST["toolchainSha256"]),
                           ("suiteSha256", BUILDS[3]["artifactSha256"])):
            with self.subTest(key=key, other=other):
                self.check("digest-role", candidate=CANDIDATE | {key: other},
                           rows=[row | {key: other} for row in ROWS])
        for pin in (SCOPE["handlerSha256"], SCOPE["inventorySha256"], BUILDS[3]["artifactSha256"]):
            builds = [BUILDS[0] | {"toolchainSha256": pin}, *BUILDS[1:]]
            with self.subTest(pin=pin):
                self.check("digest-role", candidate=CANDIDATE | {"builds": builds},
                           rows=receipts(builds[0], builds[2]) + RIGHT)

    def test_wrong_profile_seed_schedule_or_mutant(self):
        for change in ({"profile": "third"}, {"seed": None}, {"seed": 1},
                       {"schedule": None}, {"schedule": ["x", "z"]}, {"mutantId": "third"}):
            with self.subTest(change=change):
                self.check("wrong-scope", rows=[LEFT[0] | change] + ROWS[1:])

    def test_unanimous_stale_receipts_and_reduced_inventory(self):
        self.check("wrong-inventorySha256", candidate=CANDIDATE | {"inventorySha256": "f" * 64})
        self.check("wrong-candidateSha", rows=[row | {"candidateSha": "b" * 40} for row in ROWS])
        self.check("wrong-handlerSha256", rows=[row | {"handlerSha256": "b" * 64} for row in ROWS])
        self.check("wrong-inventorySha256", inventory=INVENTORY | {"cases": INVENTORY["cases"][:-1]},
                   rows=LEFT[:-1] + RIGHT[:-1])

    def test_skipped_unsupported_timeout_and_failure_even_with_named_assertion(self):
        for status in ("skipped", "unsupported", "timeout", "failed"):
            with self.subTest(status=status):
                self.check(status, rows=[LEFT[0] | {"status": status}] + ROWS[1:])
                self.check(status, rows=[LEFT[0], LEFT[1] | {"status": status}] + ROWS[2:])

    def test_only_the_requested_mutant_assertion_counts(self):
        for change, reason in [
            ({"failedAssertion": "demo.b"}, "wrong-assertion"),
            ({"failedAssertion": None}, "wrong-assertion"),
            ({"status": "passed"}, "mutant-passed"),
            ({"failedAssertion": None, "status": "passed"}, "mutant-passed"),
            ({"status": "exit-1"}, "invalid-status"),
        ]:
            with self.subTest(change=change):
                self.check(reason, rows=[LEFT[0], LEFT[1] | change] + ROWS[2:])
        self.check("wrong-assertion", rows=[LEFT[0] | {"failedAssertion": "demo.a"}] + ROWS[1:])

    def test_null_assertion_cannot_turn_a_mutant_into_a_positive(self):
        cases = INVENTORY["cases"]
        first = cases[0] | {"mutants": cases[0]["mutants"] | {"bad-a": None}}
        inventory = INVENTORY | {"cases": [first] + cases[1:]}
        pin = {"inventorySha256": hashlib.sha256(encode(inventory)).hexdigest()}
        passed = {"status": "passed", "failedAssertion": None}
        rows = [row | pin | (passed if row["mutantId"] == "bad-a" else {}) for row in ROWS]
        self.check("invalid-mutants", inventory=inventory, candidate=CANDIDATE | pin, rows=rows)

    def test_both_peers_agree_on_wrong_answer(self):
        bad = {"status": "assertion-failed", "failedAssertion": "demo.a"}
        self.check("unexpected-assertion", rows=[LEFT[0] | bad] + LEFT[1:] +
                   [RIGHT[0] | bad] + RIGHT[1:])

    def test_ambiguous_inventory_or_candidate(self):
        cases = INVENTORY["cases"]
        self.check("invalid-inventory", inventory=INVENTORY | {"cases": []})
        self.check("duplicate-case", inventory=INVENTORY | {"cases": cases + [cases[0]]})
        self.check("duplicate-field", inventory=encode(INVENTORY).replace(
            b'"bad-a":', b'"bad-a":"PRIVATE", "bad-a":'))
        self.check("duplicate-field", candidate=encode(CANDIDATE).replace(
            b'"engine":', b'"engine":"PRIVATE", "engine":', 1))
        self.check("missing-build", candidate=CANDIDATE | {"builds": BUILDS[1:]})
        self.check("duplicate-build", candidate=CANDIDATE | {"builds": BUILDS + [BUILDS[0]]})
        for field, reason in (("artifactSha256", "shared-artifact"),
                              ("toolchainSha256", "shared-toolchain"),
                              ("revisionId", "shared-revision")):
            with self.subTest(field=field):
                builds = [BUILDS[0] | {field: BUILDS[1][field]}] + BUILDS[1:]
                self.check(reason, candidate=CANDIDATE | {"builds": builds})

    def test_closed_inventory_case_and_build_shapes(self):
        cases = INVENTORY["cases"]
        inventory = INVENTORY | {"cases": [cases[0] | {"PRIVATE": True}] + cases[1:]}
        pin = {"inventorySha256": hashlib.sha256(encode(inventory)).hexdigest()}
        self.check("invalid-fields", inventory=inventory, candidate=CANDIDATE | pin,
                   rows=[row | pin for row in ROWS])
        builds = [BUILDS[0] | {"PRIVATE": True}] + BUILDS[1:]
        self.check("invalid-fields", candidate=CANDIDATE | {"builds": builds})
        extra = BUILDS[0] | {"buildKind": "debug", "artifactSha256": "c" * 64}
        self.check("extra-build", candidate=CANDIDATE | {"builds": BUILDS + [extra]})

    def test_invalid_pins_even_when_reports_match(self):
        for change, reason in [
            ({"candidateSha": "a" * 39}, "invalid-candidate"),
            ({"suiteSha256": "F" * 64}, "invalid-digest"),
            ({"handlerSha256": "F" * 64}, "invalid-digest"),
            ({"platform": "linux glibc x64"}, "invalid-scope"),
            ({"runId": ""}, "invalid-scope"),
        ]:
            with self.subTest(reason=reason):
                self.check(reason, candidate=CANDIDATE | change,
                           rows=[row | change for row in ROWS])
        for change, reason in [
            ({"revisionId": "wrv1_" + "B" * 43}, "invalid-revision"),
            ({"artifactSha256": "g" * 64}, "invalid-digest"),
            ({"toolchainSha256": "a" * 63}, "invalid-digest"),
            ({"artifactSha256": BUILDS[2]["artifactSha256"]}, "shared-artifact"),
            ({"artifactSha256": SCOPE["handlerSha256"]}, "handler-as-engine"),
        ]:
            with self.subTest(reason=reason):
                builds = [BUILDS[0] | change] + BUILDS[1:]
                self.check(reason, candidate=CANDIDATE | {"builds": builds},
                           rows=[row | change for row in LEFT[:6]] + ROWS[6:])

    def test_strict_receipts_and_redacted_diagnostics(self):
        row = LEFT[0]
        line = encode(row)
        for bad, reason in [
            (row | {"schemaVersion": True}, "wrong-version"),
            (row | {"schemaVersion": 2}, "wrong-version"),
            (row | {"kind": "PRIVATE"}, "wrong-kind"),
            (row | {"PRIVATE": "PRIVATE"}, "invalid-fields"),
            ({k: v for k, v in row.items() if k != "mutantId"}, "invalid-fields"),
            (row | {"buildKind": "debug"}, "invalid-build-kind"),
            (row | {"mutantId": []}, "invalid-mutant"),
            (row | {"seed": False}, "invalid-seed"),
            (row | {"schedule": []}, "invalid-schedule"),
            (row | {"schedule": "xy"}, "invalid-schedule"),
            (row | {"schedule": [["x"]]}, "invalid-schedule"),
            (row | {"caseId": "\ud800"}, "invalid-case"),
            (line.replace(b'"status":', b'"statu\\u0073":"PRIVATE","status":'), "duplicate-field"),
            (line + b"PRIVATE", "invalid-json"),
            (line.replace(b"demo", b"\xff"), "invalid-json"),
            (b"\n", "invalid-json"),
            (b"[" * 1500 + b"PRIVATE", "invalid-json"),
        ]:
            with self.subTest(reason=reason):
                self.check(reason, rows=ROWS[1:] + [bad])
        for value in (b"-0", b"0.0", b"0e0", b"NaN", b"Infinity", b"9007199254740992"):
            with self.subTest(number=value):
                bad = line.replace(b'"seed":0', b'"seed":' + value)
                self.check("invalid-number", rows=[bad] + ROWS[1:])

    def test_read_and_inventory_limits(self):
        line = encode(LEFT[0]).rstrip().ljust(8191)
        self.check(rows=[line + b"\n"] + ROWS[1:])
        self.check("result-too-large", rows=[line + b" \n"] + ROWS[1:])
        self.check("input-too-large", candidate=b" " * 16385)
        self.check("input-too-large", inventory=b" " * (1024 * 1024 + 1))
        deep = b"[" * 500_000 + b'"PRIVATE"' + b"]" * 500_000
        self.check("invalid-json", inventory=deep.ljust(1024 * 1024 - 1))
        case = PAIR | {"mutants": {str(i): "a" for i in range(2048)}}
        self.check("inventory-too-large", inventory=INVENTORY | {"cases": [case]})

    def test_unreadable_input_never_prints_paths(self):
        self.invoke("input-error")

    def test_fifo_and_final_symlink_refused_before_read(self):
        self.check()
        results = self.paths[2]
        regular = results.rename(results.with_name("valid-results"))
        os.mkfifo(results)
        self.invoke("not-regular-file")
        results.unlink()
        results.symlink_to(regular)
        self.invoke("input-error")


if __name__ == "__main__":
    unittest.main()
