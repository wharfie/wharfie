"""Run with python3 -B experiments/builders/benchmark_test.py. No Rust builds."""

from contextlib import nullcontext
import io
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import benchmark as bench


HOST = 'aarch64-apple-darwin'


def events(root, broken):
    unit = dict(name='count-words', kind=['bin'], src_path=str(root / 'src/main.rs'))
    if broken:
        message = dict(level='error', code=dict(code='E0599'), message='no method named `lun`')
        event = dict(reason='compiler-message', target=unit, message=message)
    else:
        output = root / 'target' / HOST / 'debug/deps/libcount_words.rmeta'
        event = dict(reason='compiler-artifact', target=unit, features=['resident'],
                     filenames=[str(output)], fresh=False)
    return [event, dict(reason='build-finished', success=not broken)]


class BenchmarkTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.home = self.root / 'cargo-home'
        self.home.mkdir()
        env = patch.dict(os.environ, CARGO_HOME=str(self.home))
        env.start()
        self.addCleanup(env.stop)

    def test_selector_controls_change_one_input_and_require_the_specific_error(self):
        errors = [
            'target `count-words` in package `count-words` requires the features: `resident`',
            "the package 'count-words' does not contain this feature: missing-resident",
            'no bin target named `missing-bin` in `count-words` package',
            'cannot specify features for packages outside of workspace',
        ]
        failures = [SimpleNamespace(returncode=101, stderr=f'error: {e}\n') for e in errors]
        with patch.object(bench.subprocess, 'run', side_effect=failures) as run:
            bench.verify_selectors(self.root, HOST)
        missing, wrong, other, outside = [call.args[0] for call in run.call_args_list]
        recipe = bench.command(HOST, 1)
        self.assertEqual(missing, [x for x in recipe if x not in ('--features', 'resident')])
        self.assertEqual(wrong, ['missing-resident' if x == 'resident' else x for x in recipe])
        self.assertEqual(other[other.index('--bin') + 1], 'missing-bin')
        self.assertEqual(['count-words' if x == 'missing-bin' else x for x in other], recipe)
        self.assertEqual(outside[outside.index('--package') + 1], 'not-count-words')
        self.assertEqual(['count-words' if x == 'not-count-words' else x for x in outside], recipe)
        for status in (0, 101):
            bad = SimpleNamespace(returncode=status, stderr='error: offline cache miss')
            with patch.object(bench.subprocess, 'run', return_value=bad), self.assertRaises(RuntimeError):
                bench.verify_selectors(self.root, HOST)

    def test_wrong_native_target_stops_before_cargo(self):
        with patch.object(sys, 'argv', ['bench', '--target', 'x86_64-unknown-linux-gnu']), \
                patch.object(bench.subprocess, 'check_output', return_value=f'host: {HOST}\nrelease: 1.100.1\n'), \
                patch.object(sys, 'stderr', new_callable=io.StringIO) as err, \
                patch.object(bench, 'verify_selectors') as controls, self.assertRaises(SystemExit):
            bench.main()
        self.assertIn(f'found {HOST}', err.getvalue())
        controls.assert_not_called()

    def test_ambient_build_settings_and_config_cannot_override_recipe(self):
        settings = dict(CARGO_BUILD_JOBS='1', CARGO_BUILD_BUILD_DIR='/shared', MAKEFLAGS='-j8',
                        RUSTFLAGS='-O', CARGO_ENCODED_RUSTFLAGS='-O', RUSTC_WRAPPER='cache',
                        CARGO_PROFILE_DEV_OPT_LEVEL='3', CC='other', CFLAGS='-O3')
        with patch.dict(os.environ, **settings, CARGO_TARGET_DIR='/shared', RUSTUP_TOOLCHAIN='1.100.1'):
            env = bench.build_env(self.root)
        self.assertFalse(settings.keys() & env.keys())
        self.assertEqual(env['CARGO_TARGET_DIR'], str(self.root / 'target'))
        self.assertEqual(env.get('RUSTUP_TOOLCHAIN'), '1.100.1')
        for path in (self.home / 'config', self.root / '.cargo/config.toml'):
            path.parent.mkdir(exist_ok=True)
            path.write_text('[build]\njobs = 1\n')
            with self.assertRaisesRegex(RuntimeError, 'Cargo configuration'):
                bench.build_env(self.root / 'child')
            path.unlink()

    def test_rejects_no_op_wrong_artifact_and_mixed_results(self):
        artifact, success = events(self.root, False)
        error, failure = events(self.root, True)
        for stream in ([success], [artifact], [artifact, failure], [error, artifact, success],
                       [dict(artifact, features=[]), success], [dict(artifact, fresh=True), success],
                       [dict(artifact, filenames=['/shared/debug/lib.rmeta']), success]):
            with self.subTest(stream=stream), self.assertRaises(RuntimeError):
                bench.read_events(map(json.dumps, stream), self.root, HOST, False, 0)
        library = dict(error, target=dict(error['target'], kind=['lib']))
        unrelated = dict(error, message=dict(error['message'], message='no method named `lunch`'))
        for stream in ([failure], [error, success], [library, failure], [unrelated, failure],
                       [error, unrelated, failure], [error, artifact, failure]):
            with self.subTest(stream=stream), self.assertRaises(RuntimeError):
                bench.read_events(map(json.dumps, stream), self.root, HOST, True, 0)

    def test_broken_edit_times_the_diagnostic_before_exit_and_rejects_exit_zero(self):
        root = bench.copy_fixture(self.root, 'worker')
        usage = SimpleNamespace(ru_utime=1, ru_stime=0, ru_maxrss=100)
        for status in (101, 0):
            child = SimpleNamespace(pid=42, stdout=map(json.dumps, events(root, True)))
            with patch.object(bench.subprocess, 'Popen', return_value=nullcontext(child)), \
                    patch.object(bench.time, 'monotonic', side_effect=[10, 11, 15]), \
                    patch.object(os, 'wait4', return_value=(42, status << 8, usage)):
                if status == 0:
                    with self.assertRaisesRegex(RuntimeError, 'Unexpected check result'):
                        bench.check(root, HOST, None, 0)
                else:
                    row = bench.check(root, HOST, None, 0)
                    self.assertEqual((row['diagnostic_s'], row['elapsed_s']), (1, 5))

    def test_preflight_then_edit_matrix_on_separate_copies(self):
        original = (bench.FIXTURE / 'src/main.rs').read_text()
        calls = []

        def cargo(cmd, cwd, env, **kwargs):
            text = (cwd / 'src/main.rs').read_text()
            broken = 'words.lun()' in text
            self.assertEqual(text, original.replace('words.len()', 'words.lun()') if broken else original)
            self.assertEqual(env['CARGO_TARGET_DIR'], str(cwd / 'target'))
            self.assertIn('--frozen', cmd)
            self.assertIn('--no-default-features', cmd)
            self.assertEqual(cmd[cmd.index('--package') + 1], 'count-words')
            self.assertEqual(cmd[cmd.index('--profile') + 1], 'dev')
            self.assertEqual(cmd[cmd.index('--target') + 1], HOST)
            self.assertEqual(cmd[cmd.index('--features') + 1], 'resident')
            self.assertEqual(cmd[cmd.index('--bin') + 1], 'count-words')
            jobs = int(cmd[cmd.index('--jobs') + 1]) if '--jobs' in cmd else None
            calls.append((cwd, jobs, broken))
            return nullcontext(SimpleNamespace(pid=101 if broken else 1,
                                               stdout=map(json.dumps, events(cwd, broken))))

        usage = SimpleNamespace(ru_utime=2, ru_stime=1, ru_maxrss=100)
        probes = [f'host: {HOST}\nrelease: 1.100.1\n', 'cc']
        with patch.object(sys, 'argv', ['bench', '--target', HOST, '--pairs', '1']), \
                patch.object(bench.platform, 'platform', return_value='test'), \
                patch.object(bench.subprocess, 'check_output', side_effect=probes), \
                patch.object(bench, 'verify_selectors') as controls, \
                patch.object(bench.subprocess, 'Popen', side_effect=cargo), \
                patch.object(os, 'wait4', lambda pid, flags: (pid, 101 << 8 if pid == 101 else 0, usage)), \
                patch.object(sys, 'stdout', new_callable=io.StringIO) as out:
            bench.main()
        header, *rows = map(json.loads, out.getvalue().splitlines())
        self.assertEqual(header['preflight']['phase'], 'clean')
        controls.assert_called_once_with(calls[0][0], HOST)
        self.assertEqual(calls[0][1:], (1, False))
        self.assertEqual(len({cwd for cwd, _, _ in calls}), 7)
        self.assertEqual([jobs for _, jobs, _ in calls[1:]], [None] * 4 + [2] * 4 + [None] * 8 + [2] * 8)
        for count in (1, 2):
            for jobs in (None, 2):
                *edits, summary = [r for r in rows if (r['worktrees'], r['jobs']) == (count, jobs)]
                self.assertEqual([r['broken'] for r in edits], ([True] * count + [False] * count) * 2)
                for row in edits:
                    self.assertEqual(row['cpu_s'], 3)
                    self.assertEqual(row['max_rss_bytes'], 100 if sys.platform == 'darwin' else 102400)
                    self.assertEqual(row['diagnostic_s'] is not None, row['broken'])
                    self.assertLessEqual(row['diagnostic_s'] or 0, row['elapsed_s'])
                self.assertEqual(summary['warm'], bench.summary(edits[2 * count:]))


if __name__ == '__main__':
    unittest.main()
