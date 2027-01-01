"""Unit tests for the runtime comparison harness."""

import errno
import stat
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

import compare
import paired


class DummyWorker:
    def __init__(self):
        self.returncode = None
        self.terminated = False
        self.killed = False

    def poll(self):
        return self.returncode

    def terminate(self):
        self.terminated = True
        self.returncode = 0

    def kill(self):
        self.killed = True
        self.returncode = -9

    def wait(self, timeout=None):
        if self.returncode is None:
            self.returncode = 0
        return self.returncode


def make_app(directory, runtime, binary_name):
    base = Path(directory).resolve()
    bin_dir = base / "bin"
    root = base / "trial"
    bin_dir.mkdir(exist_ok=True)
    root.mkdir(exist_ok=True)
    binary = bin_dir / binary_name
    binary.write_bytes(b"")
    return root, paired.App(root, runtime, binary)


class PairedHarnessTests(unittest.TestCase):
    def test_native_build_uses_the_sdk_fixture_in_a_separate_target(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            targets = set()

            def cargo(args, *, cwd, env, check):
                target = Path(args[args.index("--target-dir") + 1])
                targets.add(target)
                release = target / "release"
                release.mkdir(parents=True, exist_ok=True)
                if "bundled-node" in args:
                    self.assertEqual(cwd, paired.HERE)
                    (release / "steady-file-rs").write_text("bridge")
                else:
                    manifest = cwd / args[args.index("--manifest-path") + 1]
                    self.assertEqual(manifest.resolve(), paired.REPO / "sdk/rust/Cargo.toml")
                    self.assertIn("resident-apps", args)
                    self.assertNotIn("--all-features", args)
                    # A previously built public example must not stand in for the fixture.
                    for name in ("steady-file", "fixture-steady-file",
                                 "typed-workflows", "workflow-crash"):
                        (release / name).write_text(name)

            with (
                mock.patch.object(paired, "APPS", {"steady": paired.APPS["steady"]}),
                mock.patch.object(paired.subprocess, "check_output",
                                  return_value=b'{"artifacts":[{"path":"sea"}]}'),
                mock.patch.object(paired.subprocess, "run", side_effect=cargo),
            ):
                binaries = paired.build(root)
            self.assertEqual(len(targets), 2)
            self.assertEqual(binaries["rust"]["steady"].read_text(), "bridge")
            self.assertEqual(binaries["native"]["steady"].read_text(), "fixture-steady-file")

    def test_app_init_sets_exact_0700_permissions(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory).resolve()
            root = base / "trial"
            cache = root / "cache"
            cache.mkdir(parents=True)
            cache.chmod(0o755)
            _, app = make_app(directory, "rust", "typed-rust")
            for path in (app.home, app.data, app.tmp, app.cache, root / "empty"):
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o700)

    def test_only_the_node_host_gets_a_node_cache(self):
        with tempfile.TemporaryDirectory() as directory:
            apps = {runtime: make_app(directory, runtime, "typed-" + runtime)[1]
                    for runtime in paired.RUNTIMES}
            cached = {runtime for runtime, app in apps.items() if "WHARFIE_RUST_NODE_CACHE" in app.env}
            self.assertEqual(cached, {"rust"})
            # The operator CLI depends on the coordinator, not on the activities.
            self.assertEqual({runtime for runtime, app in apps.items() if app.rust}, {"rust", "native"})

    def test_sea_resident_waits_for_lifecycle_ready_after_active_and_handles_none_authority(self):
        with tempfile.TemporaryDirectory() as directory:
            _, app = make_app(directory, "sea", "typed-sea")

            authorities = iter([
                None,
                {"status": "RELEASED", "epoch": 1},
                {"status": "ACTIVE", "epoch": 2},
                {"status": "ACTIVE", "epoch": 2},
                {"status": "ACTIVE", "epoch": 2},
            ])
            lifecycles = iter([
                {"lifecycle": {"status": "STARTING"}},
                {"lifecycle": {"status": "STARTING"}},
                {"lifecycle": {"status": "READY"}},
            ])
            worker = DummyWorker()
            calls = []

            def fake_call(*args, **kwargs):
                calls.append(args)
                if args == ("coordinator", "inspect"):
                    return {"observedAuthority": next(authorities)}
                if args == ("admission", "status"):
                    return next(lifecycles)
                raise AssertionError(f"unexpected call: {args}")

            with (
                mock.patch.object(paired.subprocess, "Popen", return_value=worker),
                mock.patch.object(app, "call", side_effect=fake_call),
                mock.patch.object(paired.time, "sleep"),
            ):
                with app.resident(wait_ready=True):
                    self.assertEqual(app.owner, {"status": "ACTIVE", "epoch": 2})

            self.assertEqual(calls.count(("admission", "status")), 3)
            self.assertTrue(worker.terminated)

    def test_sea_resident_replace_waits_for_new_epoch_before_checking_ready(self):
        with tempfile.TemporaryDirectory() as directory:
            _, app = make_app(directory, "sea", "gate-sea")
            app.owner = {"status": "ACTIVE", "epoch": 3, "authorityId": "auth-old"}

            authorities = iter([
                {"status": "RELEASED", "epoch": 4},
                {"status": "ACTIVE", "epoch": 5},
                {"status": "ACTIVE", "epoch": 5},
            ])
            lifecycles = iter([
                {"lifecycle": {"status": "STARTING"}},
                {"lifecycle": {"status": "READY"}},
            ])
            worker = DummyWorker()
            calls = []

            def fake_call(*args, **kwargs):
                calls.append(args)
                if args == ("coordinator", "inspect"):
                    return {"observedAuthority": next(authorities)}
                if args == ("admission", "status"):
                    return next(lifecycles)
                raise AssertionError(f"unexpected call: {args}")

            with (
                mock.patch.object(app, "takeover", return_value=[]),
                mock.patch.object(paired.subprocess, "Popen", return_value=worker),
                mock.patch.object(app, "call", side_effect=fake_call),
                mock.patch.object(paired.time, "sleep"),
            ):
                with app.resident(replace=True, wait_ready=True):
                    self.assertEqual(app.owner, {"status": "ACTIVE", "epoch": 5})

            self.assertEqual(calls.count(("admission", "status")), 2)
            self.assertTrue(worker.terminated)

    def test_wait_fails_fast_on_sea_terminal_and_uncertain_dispositions(self):
        with tempfile.TemporaryDirectory() as directory:
            _, app = make_app(directory, "sea", "typed-sea")
            app.worker = DummyWorker()

            for disposition in ("ACTIVITY_UNCERTAIN", "PROTOCOL_FAILED", "CANCELLED"):
                with (
                    mock.patch.object(app, "inspect", return_value=(disposition, {})) as inspect_mock,
                    mock.patch.object(paired.time, "sleep"),
                ):
                    with self.assertRaises(AssertionError) as ctx:
                        app.wait("run-1", timeout=30)
                    self.assertEqual(ctx.exception.args, (disposition,))
                    self.assertEqual(inspect_mock.call_count, 1)


class CompareHarnessTests(unittest.TestCase):
    def test_every_runtime_takes_every_position(self):
        orders = [compare.running_order(index) for index in range(3)]
        for position in range(3):
            self.assertEqual({order[position] for order in orders}, set(paired.RUNTIMES))

    def test_ratios_compare_runtimes_within_each_trial(self):
        def sample(value):
            phases = {phase: {} for phase in ("cold", "warm", "batch", "oneApp", "twoApps")}
            return {**phases, "recovery": {"ms": value, "entries": [0, 7], "retainedRejections": 3}}

        trials = [{"rust": sample(100), "native": sample(10)}, {"rust": sample(400), "native": sample(20)},
                  {"rust": sample(50), "native": sample(20)}]
        # Only the Node host extracts an image.
        trials[0]["rust"]["recovery"]["imageBytesReused"] = 1
        self.assertEqual(compare.ratios(trials, "native", "rust"), {"recovery.ms": [0.05, 0.1, 0.4]})

    def test_measure_preserves_original_error_kills_cgroup_and_resets_group(self):
        class FakeApp:
            group = None

        with tempfile.TemporaryDirectory() as parent_dir:
            parent = Path(parent_dir)
            app = FakeApp()
            kill_seen = []

            with self.assertRaisesRegex(RuntimeError, "ORIGINAL_ERROR"):
                with compare.measure(app, parent):
                    kill_file = app.group / "cgroup.kill"
                    kill_file.write_text("0")
                    (app.group / "stray").write_text("busy")
                    kill_seen.append(kill_file)
                    raise RuntimeError("ORIGINAL_ERROR")

            self.assertIsNone(app.group)
            self.assertEqual(kill_seen[0].read_text(), "1")

    def test_measure_rejects_surviving_cgroup_processes_and_kills_them(self):
        class FakeApp:
            group = None

        with tempfile.TemporaryDirectory() as parent_dir:
            parent = Path(parent_dir)
            app = FakeApp()
            kill_seen = []

            with self.assertRaisesRegex(AssertionError, "surviving processes"):
                with compare.measure(app, parent):
                    (app.group / "cgroup.procs").write_text("4242\n")
                    kill_file = app.group / "cgroup.kill"
                    kill_file.write_text("0")
                    kill_seen.append(kill_file)

            self.assertIsNone(app.group)
            self.assertEqual(kill_seen[0].read_text(), "1")

    def test_measure_retries_transient_ebusy_on_rmdir(self):
        class FakeApp:
            group = None

        with tempfile.TemporaryDirectory() as parent_dir:
            parent = Path(parent_dir)
            app = FakeApp()
            real_rmdir = Path.rmdir
            attempts = []

            def flaky_rmdir(path):
                attempts.append(path)
                if len(attempts) == 1:
                    raise OSError(errno.EBUSY, "Device or resource busy")
                for child in path.iterdir():
                    child.unlink()
                return real_rmdir(path)

            with (
                mock.patch.object(Path, "rmdir", flaky_rmdir),
                mock.patch.object(compare.time, "sleep"),
            ):
                with compare.measure(app, parent) as metrics:
                    (app.group / "cgroup.procs").write_text("")
                    (app.group / "memory.peak").write_text("4096")
                    (app.group / "memory.stat").write_text("anon 1024\nfile 2048\n")
                    (app.group / "cpu.stat").write_text("usage_usec 2500\n")

            self.assertEqual(metrics, {
                "peakBytes": 4096, "cpuMs": 2.5, "chargedFileBytesAtEnd": 2048,
            })
            self.assertEqual(len(attempts), 2)
            self.assertIsNone(app.group)

    def test_idle_linux_requires_main_children_file_ignores_vanishing_worker_thread_and_detects_children(self):
        with tempfile.TemporaryDirectory() as proc_root:
            proc_dir = Path(proc_root) / "1234"
            task_dir = proc_dir / "task" / "1234"
            worker_dir = proc_dir / "task" / "5678"
            task_dir.mkdir(parents=True)
            worker_dir.mkdir(parents=True)
            (proc_dir / "smaps_rollup").write_text("Pss: 2048 kB\nPss_Anon: 512 kB\n")

            orig_path = compare.Path

            def fake_path(value):
                if value == "/proc":
                    return orig_path(proc_root)
                return orig_path(value)

            with (
                mock.patch.object(compare.sys, "platform", "linux"),
                mock.patch.object(compare, "Path", side_effect=fake_path),
            ):
                # Missing task/<pid>/children must not vacuously pass.
                with self.assertRaises(AssertionError):
                    compare.idle(1234)

                # Empty children passes and parses Pss/Pss_Anon.
                (task_dir / "children").write_text("")
                worker_children = worker_dir / "children"
                worker_children.write_text("")
                self.assertEqual(
                    compare.idle(1234),
                    {"pssKiB": 2048, "anonymousPssKiB": 512},
                )

                # Vanishing non-main thread between glob and read is tolerated.
                orig_read_text = Path.read_text

                def flaky_read_text(path, *args, **kwargs):
                    if path == worker_children:
                        raise ProcessLookupError(errno.ESRCH, "No such process")
                    return orig_read_text(path, *args, **kwargs)

                with mock.patch.object(Path, "read_text", flaky_read_text):
                    self.assertEqual(
                        compare.idle(1234),
                        {"pssKiB": 2048, "anonymousPssKiB": 512},
                    )

                # Live child fails assertion.
                (task_dir / "children").write_text("9999 ")
                with self.assertRaises(AssertionError):
                    compare.idle(1234)

    def test_wait_batch_drained_handles_out_of_order_sea_completion_and_fails_on_error(self):
        with tempfile.TemporaryDirectory() as directory:
            _, app = make_app(directory, "sea", "typed-sea")
            app.worker = DummyWorker()
            names = ["batch-0", "batch-1", "batch-2"]
            app.runs = {name: f"wfr_{name}" for name in names}

            pages = iter([
                {"items": [
                    {"runId": "wfr_batch-2", "status": "COMPLETED"},
                    {"runId": "wfr_batch-1", "status": "RUNNING"},
                    {"runId": "wfr_batch-0", "status": "COMPLETED"},
                ]},
                {"items": [
                    {"runId": "wfr_batch-2", "status": "COMPLETED"},
                    {"runId": "wfr_batch-1", "status": "COMPLETED"},
                    {"runId": "wfr_batch-0", "status": "COMPLETED"},
                ]},
            ])

            with (
                mock.patch.object(app, "call", side_effect=lambda *a, **k: next(pages)),
                mock.patch.object(compare.time, "sleep"),
            ):
                compare.wait_batch_drained(app, names, 32, time.monotonic() + 10)

            failed_page = {
                "items": [
                    {"runId": "wfr_batch-2", "status": "COMPLETED"},
                    {"runId": "wfr_batch-1", "status": "BLOCKED"},
                    {"runId": "wfr_batch-0", "status": "COMPLETED"},
                ]
            }
            with (
                mock.patch.object(app, "call", return_value=failed_page),
                mock.patch.object(compare.time, "sleep"),
            ):
                with self.assertRaises(AssertionError):
                    compare.wait_batch_drained(app, names, 32, time.monotonic() + 10)

    def test_wait_batch_drained_handles_rust_pending_work_and_signal_count(self):
        with tempfile.TemporaryDirectory() as directory:
            _, app = make_app(directory, "rust", "typed-rust")
            app.worker = DummyWorker()
            names = ["batch-0", "batch-1"]
            app.runs = {name: f"wfr_{name}" for name in names}

            statuses = iter([
                {"ready": 1, "started": 0, "signals": 32},
                {"ready": 0, "started": 1, "signals": 32},
                {"ready": 0, "started": 0, "signals": 32},
            ])
            with (
                mock.patch.object(app, "authority", side_effect=lambda: next(statuses)),
                mock.patch.object(compare.time, "sleep"),
            ):
                compare.wait_batch_drained(app, names, 32, time.monotonic() + 10)

            with (
                mock.patch.object(
                    app, "authority", return_value={"ready": 0, "started": 0, "signals": 31}
                ),
                mock.patch.object(compare.time, "sleep"),
            ):
                with self.assertRaises(AssertionError):
                    compare.wait_batch_drained(app, names, 32, time.monotonic() + 10)


if __name__ == "__main__":
    unittest.main()
