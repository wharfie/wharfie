"""Exercise the paired handoff with synthetic builds and independent driver-shaped reports."""

from contextlib import contextmanager
from copy import deepcopy
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import paired
import provenance
from compare import Rejected
from plan import CASE_SHA, SUITE, encode, prepare, sha
from subjects import BUILDS
import test_build_verify as builds
from test_receipts import item, peers, stream
from test_subjects import Reports


class Streams(Reports):
    """Keep the synthetic schedules. Substitute the selected build identities and byte pins."""

    def __init__(self, mode, measured):
        super().__init__(mode)
        self.subjects = measured.engine
        self.pins = measured.pins
        self.changed = self.pins["changedHandler"]
        self.inventory.update(commit=builds.CANDIDATE, caseBundleCommit=builds.CANDIDATE)
        for info in (self.info, self.judge):
            info.update(self.inventory, platform="glibc 2.39", python=paired.platform.python_version(),
                        witnessSha256=self.pins["variants"]["ordinary"]["sha256"])
        self.selected = True

    def identify(self, engine, kind, variant, delay, peer=None):
        record, doc = super().identify(engine, kind, variant, delay, peer)
        if not peer and getattr(self, "selected", False):
            record = self.subjects[engine, kind][f"{variant}-{delay}.json"]
            doc.update(inputs=record["sourceLocks"],
                       payloads={key: record["payloads"][key] for key in ("engine", "handler")})
        return record, doc

    def trial(self, engine, kind, case, name, peer=None):
        row = super().trial(engine, kind, case, name, peer)
        if name == "first-use-race":
            event = item(row["order"], action="one-winner")
            other = self.subjects[event["contender"], kind]["ordinary-2000.json"]
            event["payload"] = other["payloads"]["engine"]
        return row


def stores(name):
    def inventory(role, count):
        return dict(members=count, sha256=sha(encode([name, role])))

    native = 4 if name.startswith("rust-") else 1
    fixtures = {"other-schema": native, "partial-marker": native, "legacy-node": 12, "legacy-cargo": 2}
    return dict(ready=inventory("ready", native), fixtures={k: inventory(k, n) for k, n in fixtures.items()})


def origin(mode):
    return dict(mode=mode, schemaVersion=1, producer="paired-producer", indexSha256=provenance.INDEX[mode],
                source=dict(driverSha256=sha(encode(["driver"])), suiteSha256="2" * 64, suiteFiles=90),
                scope=dict(candidateSha=builds.CANDIDATE, suiteSha256="2" * 64,
                           platform="linux-glibc-x64", runId="101.2"))


class Paired(unittest.TestCase):
    def setUp(self):
        self.path = Path(self.enterContext(TemporaryDirectory())).resolve()
        self.artifact = self.path / "artifact"
        self.origin = origin("pr")
        self.reports = {name: encode([name]) for name in provenance.REPORTS}
        self.runs = {name: dict(namespace=f"101.2/{name}", elapsedNs=1, exit=0,
                                stores=None if name == "controls" else stores(name)) for name in self.reports}

    def test_snapshot_and_attempt(self):
        head = provenance.git("rev-parse", "HEAD").decode().strip()
        with patch.dict(os.environ, CANDIDATE_SHA=head, GITHUB_RUN_ID="101", GITHUB_RUN_ATTEMPT="2"):
            for mode, expected in provenance.INDEX.items():
                index, _ = prepare(mode)
                ctx = paired.context(mode, index)
                self.assertEqual(ctx["indexSha256"], expected)
                self.assertEqual(ctx["scope"]["runId"], "101.2")
                self.assertEqual(ctx["scope"]["candidateSha"], head)
                self.assertNotEqual(ctx["scope"]["suiteSha256"], CASE_SHA)
                files = {p.name: p.read_bytes() for p in (SUITE / "driver").iterdir() if p.is_file()}
                self.assertEqual(ctx["source"]["driverSha256"], provenance.digest(files))
                files["peer.py"] += b"\n"
                self.assertNotEqual(ctx["source"]["driverSha256"], provenance.digest(files))
                with self.assertRaises(Rejected):
                    paired.context(mode, dict(index, controls=[]))
            for bad in ("", "01", "1.1", "-1", "0"):
                with self.subTest(bad=bad), patch.dict(os.environ, GITHUB_RUN_ATTEMPT=bad), \
                        self.assertRaises(Rejected):
                    paired.context(mode, index)
        with self.assertRaises(Rejected):
            provenance.snapshot("0" * 40)

    def test_current_job_output_and_exact_members_only(self):
        digest = paired.seal(self.artifact, self.origin, {}, self.runs, self.reports)
        self.assertEqual(paired.unseal(self.artifact, digest, self.origin), ({}, self.reports))
        for key, value in (("runId", "101.1"), ("runId", "102.2"),
                           ("candidateSha", "a" * 40), ("suiteSha256", CASE_SHA)):
            stale = deepcopy(self.origin)
            stale["scope"][key] = value
            with self.subTest(key=key), self.assertRaisesRegex(Rejected, "artifact-origin"):
                paired.unseal(self.artifact, digest, stale)
        for bad in ("", "0" * 64):
            with self.assertRaises(Rejected):
                paired.unseal(self.artifact, bad, self.origin)
        extra = self.artifact / "unexpected"
        extra.touch()
        with self.assertRaisesRegex(Rejected, "artifact-members"):
            paired.unseal(self.artifact, digest, self.origin)
        extra.unlink()
        for name in provenance.REPORTS:
            path = self.artifact / (name + ".jsonl")
            path.unlink()
            with self.assertRaisesRegex(Rejected, "artifact-members"):
                paired.unseal(self.artifact, digest, self.origin)
            path.write_bytes(self.reports[name] + b"\n")
            with self.assertRaisesRegex(Rejected, "report-digest"):
                paired.unseal(self.artifact, digest, self.origin)
            path.write_bytes(self.reports[name])
        path = self.artifact / "manifest.json"
        raw = path.read_bytes()
        path.write_bytes(raw + b"\n")
        with self.assertRaisesRegex(Rejected, "manifest-digest"):
            paired.unseal(self.artifact, digest, self.origin)

    def test_incomplete_proof_even_with_matching_digest(self):
        for i, change in enumerate((dict(exit=1), dict(exit=False), dict(elapsedNs=0),
                                    dict(namespace="101.2/blood-test"), dict(stores=None),
                                    dict(stores=dict(stores("rust-test"), fixtures={})))):
            with self.subTest(change=change):
                runs = deepcopy(self.runs)
                runs["rust-test"].update(change)
                folder = self.path / str(i)
                digest = paired.seal(folder, self.origin, {}, runs, self.reports)
                with self.assertRaises(Rejected):
                    paired.unseal(folder, digest, self.origin)

    def test_store_summaries_are_role_and_build_specific(self):
        for mutation in ("reuse", "cross-engine", "unchanged", "duplicate", "legacy"):
            runs = deepcopy(self.runs)
            source = runs["rust-test"]["stores"]
            fixtures = source["fixtures"]
            if mutation == "reuse":
                runs["rust-release"]["stores"] = source
            elif mutation == "cross-engine":
                runs["blood-test"]["stores"] = source
            elif mutation == "unchanged":
                fixtures["other-schema"] = source["ready"]
            elif mutation == "duplicate":
                fixtures["partial-marker"] = fixtures["other-schema"]
            else:
                fixtures["legacy-node"], fixtures["legacy-cargo"] = fixtures["legacy-cargo"], fixtures["legacy-node"]
            folder = self.path / mutation
            digest = paired.seal(folder, self.origin, {}, runs, self.reports)
            with self.subTest(mutation=mutation), self.assertRaises(Rejected):
                paired.unseal(folder, digest, self.origin)

    def test_bounded_process_envelope(self):
        def run(script, timeout=5):
            return paired.invoke([sys.executable, "-I", "-B", "-S", "-c", script], {}, timeout)
        self.assertEqual(run("print('data')"), b"data\n")
        for script, error in (("import os; os.write(2,b'private')", "driver-stderr"),
                              ("print('{}'); raise SystemExit(2)", "driver-exit"),
                              ("print('X'*100000)", "report-size")):
            with patch.object(paired.receipts, "REPORT_LIMIT", 128), \
                    self.assertRaisesRegex(Rejected, "^" + error + "$"):
                run(script)
        with self.assertRaisesRegex(Rejected, "driver-deadline"):
            run("import signal; signal.pause()", .1)

    @contextmanager
    def producer(self, output, rejected=None):
        """Keep the real collection loop and artifact. Advance a fake clock in each phase."""
        now = 1

        def spend(ns):
            nonlocal now
            now += ns

        @contextmanager
        def arguments(name, *_):
            spend(1000)
            yield [name], None if name == "controls" else stores(name)
            spend(1000)

        def invoke(argv, env, timeout):
            spend(1_000_000)
            return self.reports[argv[-1]]

        def read_report(name, *_):
            spend(1000)
            paired.require(name != rejected, "report-binding")
            return {}

        with patch.multiple(paired, arguments=arguments, invoke=invoke, read_report=read_report,
                            measure=lambda *_: ({}, None, {}), context=lambda *_: self.origin,
                            bind=lambda *_: None, compare_all=lambda *_, **__: 624), \
                patch.object(paired.shutil, "which", return_value=sys.executable), \
                patch.object(paired.time, "monotonic_ns", lambda: now), \
                patch.dict(os.environ, GITHUB_OUTPUT=str(output)):
            yield

    def test_elapsed_time_covers_only_the_driver(self):
        output = self.path / "output"
        with self.producer(output):
            digest = paired.produce(self.path, self.artifact, self.origin, {}, {})
        self.assertEqual(output.read_text(), f"manifest_sha256={digest}\n")
        manifest = json.loads((self.artifact / "manifest.json").read_bytes())
        self.assertEqual({name: run["elapsedNs"] for name, run in manifest["reports"].items()},
                         dict.fromkeys(provenance.REPORTS, 1_000_000))

    def test_one_rejected_report_publishes_nothing(self):
        output = self.path / "output"
        for name in provenance.REPORTS:
            with self.subTest(name=name), self.producer(output, rejected=name), \
                    patch.object(paired, "failure", wraps=paired.failure) as failure:
                with self.assertRaisesRegex(Rejected, "^incomplete-producer$"):
                    paired.produce(self.path, self.artifact, self.origin, {}, {})
                # Every other report must be accepted, or this would prove nothing.
                self.assertEqual([call.args[0] for call in failure.call_args_list], [name])
            self.assertFalse(self.artifact.exists() or output.exists())

    def test_command_bindings(self):
        import ready
        fixture = self.builder()
        _, specs, _, _ = builds.verify(fixture.root, builds.CANDIDATE, "promotion")
        supplied = []

        @contextmanager
        def inputs(directory, selected, other, node, cargo):
            supplied.append((selected, other))
            kind = "release" if selected.release else "test"
            yield directory / "inputs", stores(f"{selected.engine}-{kind}")

        with patch.object(ready, "inputs", inputs):
            for engine, kind in BUILDS:
                with paired.arguments(f"{engine}-{kind}", self.path, specs, "node", "cargo") as (cmd, _):
                    self.assertIn("--promotion", cmd)
                    self.assertIn("--root-inputs", cmd)
                    self.assertIn(specs[engine, kind].program, cmd)
                    for option in ("--probe", "--verifier"):
                        self.assertEqual(option in cmd, kind == "test")
                    self.assertEqual("--release" in cmd, kind == "release")
                    self.assertEqual(supplied[-1], (specs[engine, kind],
                                                  specs["rust" if engine == "blood" else "blood", kind]))

    def builder(self):
        builds.Builds.setUpClass()
        fixture = builds.Builds()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        return fixture

    def test_complete_handoff_and_real_comparator_both_modes(self):
        fixture = self.builder()
        version = "v" + (paired.REPO / ".nvmrc").read_text().strip().removeprefix("v")
        node = dict(version=version, sha256="f" * 64,
                    packageLockSha256=sha((paired.REPO / "package-lock.json").read_bytes()))
        for mode, total in (("pr", 624), ("promotion", 638)):
            with self.subTest(mode=mode), patch.object(paired, "node_identity", return_value=node):
                ctx = origin(mode)
                index, files = prepare(mode)
                inputs, measured, _ = paired.measure(fixture.root, self.path, ctx, index)
                for alias in (inputs["timing"]["sha256"]["fixture-steady-file"],
                              inputs["timing"]["sha256"]["blood/probe"],
                              inputs["tools"]["rust"]["goSha256"], ctx["scope"]["suiteSha256"],
                              inputs["pins"]["witness"]["sha256"], index["partitions"][0]["inventorySha256"]):
                    bad = inputs | {"node": node | {"sha256": alias}}
                    with self.assertRaisesRegex(Rejected, "digest-role"):
                        paired.restore(ctx, index, bad)
                bad = deepcopy(inputs)
                bad["payloads"]["blood-release"]["reader"]["bytes"] += 1
                with self.assertRaisesRegex(Rejected, "shared-reader"):
                    paired.restore(ctx, index, bad)
                f = Streams(mode, measured)
                reports = {"controls": stream(peers(f)[0])}
                reports.update({f"{e}-{k}": stream(f.engine_rows(e, k)) for e, k in BUILDS})
                directory = self.path / mode
                digest = paired.seal(directory, ctx, inputs, self.runs, reports)
                self.assertEqual(paired.aggregate(directory, digest, ctx, index, files), total)
                rows = f.engine_rows("rust", "release")
                race = item(rows, trial="first-use-race")
                item(race["order"], action="one-winner")["payload"]["bytes"] += 1
                wrong = self.path / (mode + "-contender")
                digest = paired.seal(wrong, ctx, inputs, self.runs, reports | {"rust-release": stream(rows)})
                with self.assertRaisesRegex(Rejected, "contender-payload"):
                    paired.aggregate(wrong, digest, ctx, index, files)
                bad = deepcopy(inputs)
                bad["payloads"]["rust-test"]["engine"]["sha256"] = "a" * 64
                with self.assertRaisesRegex(Rejected, "source-payload"):
                    paired.restore(ctx, index, bad)
                bad = deepcopy(inputs)
                bad["tools"]["blood"]["go"] = "go1.1.1"
                with self.assertRaisesRegex(Rejected, "toolchain-digest"):
                    paired.restore(ctx, index, bad)
                # A self-consistent envelope around a repeated engine report
                # still has to pass the primary stage and exact cell checks.
                directory = self.path / (mode + "-repeat")
                reports["blood-release"] = reports["rust-release"]
                digest = paired.seal(directory, ctx, inputs, self.runs, reports)
                with self.assertRaises(Rejected):
                    paired.aggregate(directory, digest, ctx, index, files)


if __name__ == "__main__":
    unittest.main()
