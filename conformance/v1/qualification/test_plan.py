"""Synthetic M1 inventories and full comparator runs. No engine input."""

import base64
from collections import Counter
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from batch import bind, workflow
from compare import Rejected
from plan import CASE_SHA, PROFILE, SUITE, encode, expand, prepare, sha


SCOPE = workflow("1" * 40, "2" * 64, 101, 2)


def digest(*labels):
    return sha(encode(labels))


def build(engine, kind, variant, delay):
    raw = hashlib.sha256(encode(["synthetic", engine, variant, delay])).digest()
    return dict(engine=engine, buildKind=kind,
                revisionId="wrv1_" + base64.urlsafe_b64encode(raw).decode().rstrip("="),
                artifactSha256=digest("image", engine, kind),
                toolchainSha256=digest("tools", engine))


def expected_actions():
    """Independent fixture for every receipt. Use locked cuts verbatim, and
    spell out each remaining family without calling the inventory generator.
    """
    matrix = json.loads((SUITE / "trials.json").read_bytes())
    orders = json.loads((SUITE / "schedules.json").read_bytes())
    timer = json.loads((SUITE / "timer-replay-01.json").read_bytes())
    expected = {}

    def put(case, trial, kind, actions):
        key = case, trial, kind
        assert key not in expected, key
        expected[key] = ["trial:" + trial] + actions

    def cut(tokens):
        out = []
        for token in tokens:
            if token[0] == "@":
                out.extend(cut(orders["sequences"][token[1:]]))
            else:
                out.append(token)
        return out

    ready = "fresh write-A start".split()
    work = ready + ["worker"]
    waiting = work + ["wait-committed", "replace-B"]
    end = ["inspect-completed", "drain", "delete"]
    completed = waiting + end
    trials = matrix["cases"]
    for case, columns in trials.items():
        for column, names in columns.items():
            for name in names:
                for kind in (["release", "test"] if column == "both" else ["test"]):
                    if name in orders["cuts"].get(case, {}):
                        steps = cut(orders["cuts"][case][name])
                    elif case in ("timer-replay-01", "timer-replay-60"):
                        steps = timer["actions"].copy()
                        if (case, name, kind) == ("timer-replay-01", "before", "test"):
                            steps[9:9] = ["capture-ack", "release-capture", "cleanup-ack"]
                    elif case == "lost-start-01":
                        assert name == "after-entry"
                        steps = timer["negative"]["actions"]
                    elif case == "evidence-pair-01":
                        steps = timer["verification"]["actions"]
                    elif case == "wire-01":
                        if name in ("split", "regular-file", "backpressure"):
                            steps = ["direct-handler", *waiting, "inspect-completed", "output", "drain", "inspect-idle"]
                        elif name in ("mapper-malformed", "mapper-trailing", "mapper-exit"):
                            steps = ["fresh", "start", "check-unchanged"]
                        else:
                            state = "failed" if name in ("failed", "protocol-failed") else "blocked"
                            steps = [*work, "inspect-" + state, "output", "drain", "inspect-idle"]
                    elif case == "identity-01":
                        if name in ("swapped-domain", "sibling-step", "stale-generation"):
                            steps = waiting + ("set-due inspect-completed output drain inspect-idle "
                                               "check-source copy-store check-copy replace-link export "
                                               "output check-unchanged check-source").split()
                        else:
                            steps = ["fresh", name]
                    elif case == "settings-01":
                        if name in ("takeover-relative", "takeover-missing"):
                            steps = work + ["wait-committed", "kill-reap", "replace-B", "settings-refused", "takeover"]
                        else:
                            steps = ready + ["settings-refused", "worker", "wait-committed", "replace-B"]
                        steps += end + ["output"]
                    elif case == "root-01":
                        steps = {
                            "missing": ["fresh", "not-found"],
                            "first-use-race": ["fresh", "write-A", "queued-both", "one-winner"],
                            "other-revision": ready + ["pin-delay", "inspect", "start-Q", "check-unchanged"],
                            "other-app": ready + ["wrong-store"] * 2,
                            "ambiguous": ready + ["wrong-store"] * 2,
                        }.get(name, ["fresh", "wrong-store", "wrong-store"])
                    elif case == "descriptor-01":
                        pin = {"valid": "pin-original", "changed-handler": "replace-handler",
                               "stale-pin": "retain-pin"}.get(name, "pin-mutant")
                        steps = ["fresh", pin, "inspect", "check-unchanged"]
                    elif case == "codec-01":
                        if name.startswith("document-"):
                            steps = ["fresh", name]
                        else:
                            inspect = ["pin-literal", "inspect", "check-unchanged"]
                            probe = inspect.copy()
                            if kind == "test" and not name.startswith("authored-"):
                                probe.append("canonical")
                            extra = {"bom": inspect, "trailing": probe, "order-equivalent": probe}
                            steps = ["fresh", *probe, *extra.get(name, [])]
                    elif case == "cli-01":
                        steps = ["fresh", "ordinary-argv"]
                    elif case in ("mapper-01", "usage-01"):
                        accepted = name in ("path-4095", "path-4096")
                        steps = ["fresh", "invoke", "inspect-ready" if accepted else "check-unchanged"]
                    elif case == "consent-01" and column == "both":
                        if name.startswith("confirmed-"):
                            steps = (completed if name == "confirmed-cleanup" else ["fresh"]) + [name]
                        elif name == "redaction":
                            steps = completed + ["conflict", name]
                        else:
                            steps = completed if name.startswith("present-") else ["fresh"]
                            steps = steps + ["consent-refused", "consent-refused", name]
                    elif case in ("consent-01", "observation-01"):
                        steps = completed + ["completed-copy"]
                        if name in ("missing-start", "changed-start"):
                            steps += work + ["kill-reap", "unreleased-copy"]
                    else:
                        raise AssertionError((case, name, kind))
                    put(case, name, kind, steps)
    return expected


def expected_partitions(mode):
    """Choose the primary executable and delay before looking at any index."""
    groups = {}
    for (case, trial, kind), actions in expected_actions().items():
        if case == "timer-replay-60" and mode == "pr":
            continue
        variant = "ordinary"
        if case == "wire-01":
            variant = trial
        elif (case, trial) == ("mapper-01", "timeout"):
            variant = "mapper-timeout"
        delay = 60000 if case == "timer-replay-60" else 2000
        groups.setdefault((variant, delay), []).append(dict(
            caseId=case, profile=PROFILE, buildKind=kind, seed=1, schedule=actions))
    return groups


def controls():
    # The catches come from the fixed peer contract, independently of
    # index.json. Both the pass summary and every catch must agree with it.
    timer = json.loads((SUITE / "timer-replay-01.json").read_bytes())
    matrix = json.loads((SUITE / "trials.json").read_bytes())
    rows = []
    for case, trial in ((case, name) for case, names in matrix["controls"].items() for name in names):
        row = dict(case=case, trial=trial, seed=1, result="pass", variants=[],
                   assertion=None if case == "valid-orderings" else trial)
        steps = []
        if case == "valid-orderings":
            if trial.startswith("admission-"):
                steps = ["fresh", "race-P-Q", "inspect-ready"]
                row["order"] = [
                    dict(action="fresh", ms=0),
                    dict(action="peer-mapped", epoch=None, occurrence=1, clock=100, ms=10),
                    dict(action="peer-mapped", epoch=None, occurrence=1, clock=99, ms=11),
                    dict(action="race-P-Q", winner=0 if trial == "admission-p" else 1, mapped=2, ms=25),
                    dict(action="checkpoint", head=1, epoch=1, entries=0, ms=30),
                    dict(action="checkpoint", head=1, epoch=1, entries=0, ms=40),
                    dict(action="checkpoint", head=1, epoch=1, entries=0, ms=50),
                    dict(action="inspect-ready", ms=51),
                ]
                row["transactions"] = [1]
            elif trial == "verifier":
                row["order"] = timer["verification"]["actions"]
            elif trial.startswith("dispatch-"):
                before = trial.endswith("before")
                row["offsets"] = [1100, 1250, 2020, 2040, 2100] if before else [2500, 2650, 2670, 2690, 2750]
                row["samples"] = ([[1250, 2000, 2000, None]] if before else []) + [
                    [row["offsets"][2], 2000, None, 5]]
                reset = [1100, 1250, 3250, 3270, 3330] if before else [2500, 2650, 4650, 4670, 4730]
                rows.append(dict(result="exercise", timing=trial, assertion="original-dispatch",
                                 offsets=reset, samples=[[reset[2], 2000, None, 5]]))
            else:
                steps = timer["actions"].copy()
                if trial.startswith("before-"):
                    steps[9:9] = ["capture-ack", "release-capture", "cleanup-ack"]
                row["transactions"] = ([1, 2, 3, 4, 5, 5, 5, 6] if trial.endswith("combined")
                                       else list(range(1, 9)))
        else:
            variants = {
                "reset-dispatch": [(case, False, "before"), (case, False, "after")],
                "same-wrong-answer": [(case, False, "before"), (case, True, "before")],
                "mixed-admission": [(case, False, "conflict-race")],
                "projection-drift": [("projection-drift", False, "before"),
                                     ("disposition-drift", False, "protocol-failed"),
                                     ("admission-drift", False, "before")],
            }.get(case, [(case, False, "before")])
            row["variants"] = [dict(change=c, combined=b, trial=t) for c, b, t in variants]
        for variant in row["variants"]:
            variant["descriptorSha256"] = digest("peer", variant)
            rows.append(dict(result="caught", control=row["case"], assertion=trial,
                             change=variant["change"], timing=variant["trial"],
                             combined=variant["combined"], matrix=True, isolated=True))
        rows.append(dict(row, actions=steps, schedule=["trial:" + trial, *steps]))
    for name, assertion in (("wrong-cut", "cut-key"), ("short-capture", "short-frame")):
        rows.append(dict(result="caught", control=name, assertion=assertion, change=name,
                         timing="before", combined=False, matrix=False, isolated=True))
    return rows


class PlanControls(unittest.TestCase):
    def check_index(self, index, groups):
        self.assertEqual(index["mode"], self.mode)
        self.assertEqual(index["profile"], "m1.timer.v1")
        self.assertEqual(index["platform"], "linux-glibc-x64")
        self.assertEqual(index["caseBundleSha256"], CASE_SHA)
        actual = [(p["file"], p["stagedVariant"], p["delayMs"]) for p in index["partitions"]]
        self.assertCountEqual(actual, [(f"{v}-{d}.json", v, d) for v, d in groups])
        for p in index["partitions"]:
            entries = groups[p["stagedVariant"], p["delayMs"]]
            self.assertEqual(encode(p["counts"]), encode(Counter(c["buildKind"] for c in entries)))

    def stage(self, mode="pr"):
        groups = expected_partitions(mode)
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.directory = self.root / mode
        command = [sys.executable, "-I", "-B", "-S", HERE / "plan.py", mode, self.directory]
        subprocess.run(command, check=True, stdout=subprocess.PIPE, timeout=10)
        self.mode = mode
        self.index = json.loads((self.directory / "index.json").read_bytes())
        self.controls = controls()
        self.check_index(self.index, groups)
        by_file = {p["file"]: p for p in self.index["partitions"]}
        self.handlers = {}
        self.stages = []
        self.streams = {}
        self.rows = {}
        for (variant, delay), cases in sorted(groups.items()):
            name = f"{variant}-{delay}.json"
            part = by_file[name]
            self.handlers[variant] = digest("handler", variant)
            images = {(e, k): build(e, k, variant, delay) for e in ("rust", "blood")
                      for k in ("test", "release")}
            self.stages.append(dict(file=name, stagedVariant=variant, delayMs=delay,
                                    builds=list(images.values())))
            results = []
            raw = (self.directory / name).read_bytes()
            self.assertEqual(sha(raw), part["inventorySha256"])
            self.assertCountEqual([encode(row) for row in json.loads(raw)["cases"]],
                                  [encode(row | dict(mutants={})) for row in cases])
            for case in cases:
                for engine in ("blood", "rust"):
                    subject = case | images[engine, case["buildKind"]]
                    results.append(dict(kind="wharfie.qualification.result", schemaVersion=1,
                                        **SCOPE, **subject,
                                        inventorySha256=sha(raw), handlerSha256=self.handlers[variant],
                                        mutantId=None, status="passed", failedAssertion=None))
            self.rows[name] = results
            self.streams[name] = self.root / (name + "l")
            self.write(name, results[::-1])
        self.batch = self.bind()

    def bind(self):
        return bind(self.mode, self.directory, SCOPE, self.handlers, self.stages)

    def write(self, name, rows):
        self.streams[name].write_bytes(b"".join(map(encode, rows)))

    def check(self, *, controls=None, scope=SCOPE, partitions=None):
        return self.batch.check(scope, self.controls if controls is None else controls,
                                self.streams.items() if partitions is None else partitions)

    def test_full_matrix_both_modes(self):
        matrix = json.loads((SUITE / "trials.json").read_bytes())
        for mode, counts, partitions in (("pr", (183, 129), 26), ("promotion", (188, 131), 27)):
            self.stage(mode)
            expected = set()
            for case, cols in matrix["cases"].items():
                if case == "timer-replay-60" and mode == "pr":
                    continue
                for column, trials in cols.items():
                    for trial in trials:
                        variant = "ordinary"
                        if case == "wire-01":
                            variant = trial
                        if (case, trial) == ("mapper-01", "timeout"):
                            variant = "mapper-timeout"
                        delay = 60000 if case == "timer-replay-60" else 2000
                        for kind in (("test", "release") if column == "both" else ("test",)):
                            expected.add((f"{variant}-{delay}.json", case, kind, "trial:" + trial))
            actual = []
            for name, rows in self.rows.items():
                for row in rows[::2]:
                    self.assertEqual((row["profile"], row["seed"]), (PROFILE, 1))
                    self.assertTrue(2 <= len(row["schedule"]) <= 32)
                    actual.append((name, row["caseId"], row["buildKind"], row["schedule"][0]))
            self.assertEqual(len(self.streams), partitions)
            self.assertEqual(set(actual), expected)
            self.assertEqual(len(actual), len(expected))
            self.assertEqual(Counter(k for _, _, k, _ in actual), dict(zip(("test", "release"), counts)))
            self.assertEqual(self.check(), 2 * sum(counts))
            print(mode, partitions, "partitions;", 2 * sum(counts), "synthetic receipts matched;",
                  "22 controls, 19 caught variants, two retimed probes")

    def test_swapped_index_metadata_preserves_files_and_digests(self):
        groups = expected_partitions("promotion")
        self.stage("promotion")
        path = self.directory / "index.json"
        for field, a, b in (("stagedVariant", "effect-request-2000.json", "effect-request-failed-2000.json"),
                            ("delayMs", "ordinary-2000.json", "ordinary-60000.json")):
            index = deepcopy(self.index)
            by_file = {p["file"]: p for p in index["partitions"]}
            left, right = by_file[a], by_file[b]
            left[field], right[field] = right[field], left[field]
            with self.subTest(field=field), self.assertRaises(AssertionError):
                self.check_index(index, groups)
            path.write_bytes(encode(index))
            with self.subTest(index=field), self.assertRaisesRegex(Rejected, "^plan-index$"):
                self.bind()
            path.write_bytes(encode(self.index))
            stages = deepcopy(self.stages)
            for stage in stages:
                stage[field] = by_file[stage["file"]][field]
            with self.subTest(stages=field), self.assertRaisesRegex(Rejected, "^misplaced-stage$"):
                bind(self.mode, self.directory, SCOPE, self.handlers, stages)

    def test_concrete_recipes(self):
        _, files = prepare("promotion")
        cases = {(r["caseId"], r["schedule"][0][6:], r["buildKind"]): r["schedule"][1:]
                 for data in files.values() for r in json.loads(data)["cases"]}
        for mode in ("test", "release"):
            ordinary = cases["timer-replay-01", "before", mode]
            self.assertEqual("capture-ack" in ordinary, mode == "test")
            self.assertEqual(cases["timer-replay-60", "before", mode],
                             cases["timer-replay-01", "after", mode])
            inspect = ["pin-literal", "inspect", "check-unchanged"]
            for trial in ("order-equivalent", "trailing"):
                self.assertEqual(cases["codec-01", trial, mode],
                                 ["fresh"] + (inspect + (["canonical"] if mode == "test" else [])) * 2)
            self.assertEqual(cases["root-01", "other-revision", mode],
                             ["fresh", "write-A", "start", "pin-delay", "inspect", "start-Q", "check-unchanged"])
            self.assertEqual(cases["consent-01", "present-value", mode][-3:],
                             ["consent-refused", "consent-refused", "present-value"])
        self.assertEqual(cases["observation-01", "changed-start", "test"][-7:],
                         ["completed-copy", "fresh", "write-A", "start", "worker", "kill-reap", "unreleased-copy"])
        self.assertEqual(len(cases["drain-01", "interrupted", "release"]), 30)
        with self.assertRaisesRegex(Rejected, "sequence-reference"):
            list(expand(["@a"], {"a": ["@b"], "b": ["@a"]}))

    def test_plan_replacement(self):
        self.stage()
        extra = self.directory / "unexpected"
        extra.write_bytes(b"sentinel")
        with self.assertRaisesRegex(Rejected, "^plan-members$"):
            self.bind()
        result = subprocess.run([sys.executable, "-I", "-B", "-S", HERE / "plan.py",
                                 "promotion", self.directory], capture_output=True, timeout=10)
        self.assertEqual((result.returncode, result.stdout, result.stderr),
                         (1, b"", b"preparation: input-output\n"))
        self.assertEqual(extra.read_bytes(), b"sentinel")
        extra.unlink()
        self.bind()
        path = self.directory / "ordinary-2000.json"
        raw = json.loads(path.read_bytes())
        raw["cases"][0]["schedule"] = raw["cases"][0]["schedule"][::-1]
        path.write_bytes(encode(raw))
        with self.assertRaisesRegex(Rejected, "plan-inventory"):
            self.bind()
        self.index["partitions"][0]["inventorySha256"] = sha(path.read_bytes())
        (self.directory / "index.json").write_bytes(encode(self.index))
        with self.assertRaisesRegex(Rejected, "plan-index"):
            self.bind()

    def test_staged_inputs(self):
        self.stage("promotion")
        for scope in (dict(runId="101"), dict(platform="other"), dict(suiteSha256=CASE_SHA)):
            with self.subTest(scope=scope), self.assertRaisesRegex(Rejected, "^workflow-scope$"):
                bind(self.mode, self.directory, SCOPE | scope, self.handlers, self.stages)
        last = self.stages.pop()
        with self.assertRaisesRegex(Rejected, "missing-partition"):
            self.bind()
        self.stages.append(self.stages[0])
        with self.assertRaisesRegex(Rejected, "duplicate-partition"):
            self.bind()
        self.stages[-1] = last
        for change, reason in ((dict(file="unknown"), "unknown-partition"),
                               (dict(stagedVariant="other"), "misplaced-stage"),
                               (dict(delayMs=60000), "misplaced-stage"),
                               (dict(builds=last["builds"][:-1]), "missing-build"),
                               (dict(builds=self.stages[0]["builds"]), "cross-partition-revision")):
            self.stages[-1] = last | change
            with self.assertRaisesRegex(Rejected, reason):
                self.bind()
        self.stages[-1] = last
        self.handlers["split"] = self.handlers["ordinary"]
        with self.assertRaisesRegex(Rejected, "variant-handlers"):
            self.bind()
        with self.assertRaisesRegex(Rejected, "full-suite"):
            workflow("1" * 40, CASE_SHA, 101, 2)
        with self.assertRaisesRegex(Rejected, "workflow-attempt"):
            workflow("1" * 40, "2" * 64, 101, 0)

    def test_inputs_frozen_before_collection(self):
        self.stage()
        scope = SCOPE.copy()
        self.batch = bind(self.mode, self.directory, scope, self.handlers, self.stages)
        scope["candidateSha"] = "0" * 40
        self.handlers.clear()
        self.stages[0]["builds"][0].clear()
        for path in self.directory.iterdir():
            path.unlink()
        self.assertEqual(self.check(), 624)

    def test_fixed_builds_across_partitions(self):
        self.stage("promotion")
        for target in ("ordinary-60000.json", "split-2000.json"):
            for field in ("toolchainSha256", "artifactSha256"):
                for swap in (True, False):
                    stages = deepcopy(self.stages)
                    builds = next(s["builds"] for s in stages if s["file"] == target)
                    if swap:
                        # Both engines' local invariants still hold in this file.
                        for a, b in ((0, 2), (1, 3)):
                            builds[a][field], builds[b][field] = builds[b][field], builds[a][field]
                    else:
                        builds[1][field] = digest("recompiled", field)
                    with self.subTest(target=target, field=field, swap=swap), \
                            self.assertRaisesRegex(Rejected, "^cross-partition-build$"):
                        bind(self.mode, self.directory, SCOPE, self.handlers, stages)
        # Array order is irrelevant, even when every partition differs.
        self.stages[-1]["builds"].reverse()
        self.bind()

    def test_unrelated_digest_roles(self):
        self.stage()
        index = sha(encode(self.index))
        inventory = self.index["partitions"][-1]["inventorySha256"]
        image = self.stages[0]["builds"][0]
        for digest_pin in (index, inventory, self.handlers["ordinary"],
                           image["artifactSha256"], image["toolchainSha256"]):
            with self.subTest(suite=digest_pin), self.assertRaisesRegex(Rejected, "^digest-role$"):
                bind(self.mode, self.directory, SCOPE | dict(suiteSha256=digest_pin),
                     self.handlers, self.stages)
        for digest_pin in (CASE_SHA, index, inventory, image["toolchainSha256"]):
            with self.subTest(handler=digest_pin), self.assertRaisesRegex(Rejected, "^digest-role$"):
                bind(self.mode, self.directory, SCOPE, self.handlers | dict(ordinary=digest_pin),
                     self.stages)
        # A different handler's pin must be rejected in the very first stage.
        image["artifactSha256"] = self.handlers["ordinary"]
        with self.assertRaisesRegex(Rejected, "^handler-as-engine$"):
            self.bind()
        for stage in self.stages:
            stage["builds"][0]["artifactSha256"] = index
        with self.assertRaisesRegex(Rejected, "^digest-role$"):
            self.bind()

    def test_partition_union(self):
        self.stage()
        pairs = list(self.streams.items())
        for inputs, reason in ((pairs[:-1], "missing-partition"), (pairs[:-1] + pairs[:1], "duplicate-partition"),
                               (pairs + [("extra", pairs[0][1])], "unknown-partition")):
            with self.assertRaisesRegex(Rejected, reason):
                self.check(partitions=inputs)
        a, b = "split-2000.json", "regular-file-2000.json"
        self.streams[a], self.streams[b] = self.streams[b], self.streams[a]
        with self.assertRaisesRegex(Rejected, "wrong-inventorySha256"):
            self.check()

    def test_real_comparator_rejects_incomplete_or_mixed_receipts(self):
        self.stage()
        name = "ordinary-2000.json"
        first, *rest = self.rows[name]
        other = self.rows["mapper-timeout-2000.json"][0]
        for changed, reason in ((rest, "missing-case"), (rest + [rest[0]], "duplicate-result"),
                                (self.rows[name][::2], "missing-engine")):
            self.write(name, changed)
            with self.assertRaisesRegex(Rejected, reason):
                self.check()
        for key, bad, reason in (
                ("schedule", first["schedule"][::-1], "wrong-scope"),
                ("caseId", "added", "extra-result"), ("seed", 2, "wrong-scope"),
                ("revisionId", other["revisionId"], "wrong-revisionId"),
                ("handlerSha256", other["handlerSha256"], "wrong-handlerSha256"),
                ("candidateSha", "3" * 40, "wrong-candidateSha"), ("runId", "101.1", "wrong-runId"),
                ("platform", "other", "wrong-platform"), ("suiteSha256", CASE_SHA, "wrong-suiteSha256"),
                ("status", "unsupported", "unsupported")):
            with self.subTest(key=key), self.assertRaisesRegex(Rejected, reason):
                self.write(name, [first | {key: bad}, *rest])
                self.check()

    def test_each_judge_subprobe_is_mandatory_once(self):
        self.stage()
        with self.assertRaisesRegex(Rejected, "control-scope"):
            self.check(scope=SCOPE | dict(runId="101.1"))
        self.assertEqual(len(self.controls), 22 + 19 + 2)
        for i, row in enumerate(self.controls):
            with self.subTest(row=i), self.assertRaisesRegex(Rejected, "control-coverage"):
                self.check(controls=self.controls[:i] + self.controls[i+1:])
            reason = {"pass": "control-key", "exercise": "reset-control",
                      "caught": "control-coverage"}[row["result"]]
            with self.subTest(extra=i), self.assertRaisesRegex(Rejected, f"^{reason}$"):
                self.check(controls=self.controls + [row])
        for field, value, key, change, reason in (
                ("trial", "after-combined", "transactions", list(range(1, 9)), "writer-order"),
                ("trial", "verifier", "order", [], "verifier-order"),
                ("trial", "verifier", "seed", True, "control-key"),
                ("trial", "projection", "variants", [], "control-variants"),
                ("trial", "projection", "assertion", "other", "control-assertion"),
                ("change", "admission-drift", "assertion", "authority-session", "control-coverage"),
                ("change", "same-wrong-answer", "combined", 0, "control-coverage"),
                ("change", "accept-all", "isolated", False, "control-coverage"),
                ("change", "short-capture", "isolated", None, "control-coverage"),
                ("timing", "dispatch-after", "assertion", "other", "reset-control")):
            rows = deepcopy(self.controls)
            next(r for r in rows if r.get(field) == value)[key] = change
            with self.subTest(value=value, key=key), self.assertRaisesRegex(Rejected, f"^{reason}$"):
                self.check(controls=rows)
        # Preserve the total and both exercise records, but count one catch twice.
        rows = deepcopy(self.controls)
        resets = [r for r in rows if r.get("change") == "reset-dispatch"]
        self.assertCountEqual([r["timing"] for r in resets], ["before", "after"])
        next(r for r in resets if r["timing"] == "after")["timing"] = "before"
        with self.assertRaisesRegex(Rejected, "^control-coverage$"):
            self.check(controls=rows)

    def test_conflicting_admission_observations(self):
        self.stage()
        for name in ("admission-p", "admission-q"):
            for mutation in ("race-P-P", "race-P-Q", "wrong-winner", "unmapped", "extra-entry"):
                rows = deepcopy(self.controls)
                order = next(r["order"] for r in rows if r.get("trial") == name)
                if mutation.startswith("race-"):
                    order.insert(0, dict(action=mutation, winner=0, mapped=2))
                elif mutation == "wrong-winner":
                    order[3]["winner"] = 1 - order[3]["winner"]
                elif mutation == "unmapped":
                    order[3]["mapped"] = 1
                else:
                    order[4]["entries"] = False
                with self.subTest(name=name, mutation=mutation), self.assertRaisesRegex(Rejected, "^race-order$"):
                    self.check(controls=rows)

    def test_positive_schedules_and_control_observations(self):
        self.stage()
        for i, row in enumerate(self.controls):
            if row["result"] == "pass":
                for key in ("actions", "schedule", "both"):
                    rows = deepcopy(self.controls)
                    fields = ("actions", "schedule") if key == "both" else (key,)
                    for field in fields:
                        values = rows[i][field]
                        if "cleanup-ack" in values:
                            values.remove("cleanup-ack")
                        else:
                            values.append("extra-action")
                    with self.subTest(row=i, key=key), self.assertRaisesRegex(Rejected, "^control-schedule$"):
                        self.check(controls=rows)
            if "offsets" in row:
                for field in ("offsets", "samples"):
                    rows = deepcopy(self.controls)
                    rows[i][field].pop(0)
                    with self.subTest(row=i, field=field), self.assertRaisesRegex(Rejected, "^dispatch-control$"):
                        self.check(controls=rows)
            if len(row.get("variants", [])) > 1:
                for reason in ("control-descriptor", "control-variants"):
                    rows = deepcopy(self.controls)
                    variants = rows[i]["variants"]
                    if reason == "control-variants":
                        variants.reverse()
                    else:
                        variants[0]["descriptorSha256"] = "invalid"
                    with self.subTest(row=i, reason=reason), self.assertRaisesRegex(Rejected, f"^{reason}$"):
                        self.check(controls=rows)

    def test_fixed_writer_histories(self):
        self.stage()
        for trial, invalid in (("before-separate", [1, 2, 3, 4, 6, 5, 7, 8]),
                               ("after-separate", [1, 2, 3, 4, 5, 6, 7, 7]),
                               ("before-combined", [1, 1, 1, 1, 2, 2, 2, 2]),
                               ("after-combined", [1, 2, 3, 4, 6, 6, 6, 7]),
                               ("admission-p", [True]), ("admission-q", [2])):
            rows = deepcopy(self.controls)
            next(row for row in rows if row.get("trial") == trial)["transactions"] = invalid
            with self.subTest(trial=trial), self.assertRaisesRegex(Rejected, "writer-order"):
                self.check(controls=rows)


if __name__ == "__main__":
    unittest.main()
