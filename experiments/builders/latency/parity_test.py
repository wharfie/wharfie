"""Run with python3 -B experiments/builders/latency/parity_test.py. Offline.

Uses real local Cargo on a tiny crate without dependencies. This tests the
controls a warm worker must pass, not a worker, transfer or lease."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch


OLD = 1_577_836_800  # 2020-01-01, older than any build output.
BASE = {
    'Cargo.toml': '[package]\nname = "parity"\nversion = "0.1.0"\nedition = "2024"\n\n[workspace]\n',
    'Cargo.lock': 'version = 4\n\n[[package]]\nname = "parity"\nversion = "0.1.0"\n',
    'src/main.rs': 'mod extra;\nconst _: () = assert!(include_bytes!("app.json")[1] == b\'1\');\n'
                   'fn main() {\n    println!("{}", extra::WORDS.len());\n}\n',
    'src/extra.rs': 'pub const WORDS: [u8; 1] = [1];\n',
    'src/app.json': '[1]\n',
}


def edit(**changes):
    files = dict(BASE, **{f'src/{k.replace("_", ".")}': v for k, v in changes.items()})
    return {name: text for name, text in files.items() if text is not None}


BROKEN = edit(main_rs=BASE['src/main.rs'].replace('.len()', '.lun()'))


def sync(root, files, preserve_mtime=False):
    """Make root/src exactly this file set. The receiver sets modification times."""
    for path in (root / 'src').glob('*'):
        if f'src/{path.name}' not in files:
            path.unlink()
    for name, text in files.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        if not path.exists() or path.read_text() != text:
            path.write_text(text)
        if preserve_mtime:
            os.utime(path, (OLD, OLD))


def check(root, *, expect_fresh=False):
    env = {k: os.environ[k] for k in ('HOME', 'PATH', 'TMPDIR', 'RUSTUP_HOME', 'RUSTUP_TOOLCHAIN', 'CARGO_HOME')
           if k in os.environ}
    result = subprocess.run(['cargo', 'check', '--frozen', '--message-format=json'], cwd=root,
                            env=dict(env, CARGO_TARGET_DIR=str(root / 'target')), capture_output=True, text=True)
    found = []
    artifacts = []
    for event in map(json.loads, result.stdout.splitlines()):
        if event['reason'] == 'compiler-artifact':
            target = event['target']
            if target['name'] == 'parity' and target['kind'] == ['bin']:
                artifacts.append(event.get('fresh'))
        if event['reason'] == 'compiler-message' and event['message']['level'] == 'error':
            message = event['message']
            spans = [(s['file_name'], s['line_start']) for s in message['spans'] if s['is_primary']]
            found.append(((message.get('code') or {}).get('code'), spans))
    if result.returncode not in (0, 101) or (result.returncode == 101) != bool(found):
        raise RuntimeError(result.stderr[-2000:])
    if result.returncode == 0 and (len(artifacts) != 1 or artifacts[0] is not expect_fresh):
        raise RuntimeError(f'Expected one parity binary with fresh={expect_fresh}, got {artifacts}')
    return result.returncode, found


@unittest.skipUnless(shutil.which('cargo'), 'needs local Cargo')
class ParityTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()

    def clean(self, files):
        with tempfile.TemporaryDirectory(dir=self.root) as temp:
            sync(Path(temp), files)
            return check(Path(temp))

    def test_checks_keep_the_selected_toolchain(self):
        artifact = dict(reason='compiler-artifact', target=dict(name='parity', kind=['bin']), fresh=False)
        done = subprocess.CompletedProcess([], 0, stdout=json.dumps(artifact), stderr='')
        with patch.dict(os.environ, RUSTUP_TOOLCHAIN='1.100.1'), \
                patch.object(subprocess, 'run', return_value=done) as run:
            self.assertEqual(check(self.root), (0, []))
        self.assertEqual(run.call_args.kwargs['env']['RUSTUP_TOOLCHAIN'], '1.100.1')

    def test_client_mtimes_hide_a_same_size_error_from_a_warm_worker(self):
        self.assertEqual(len(BROKEN['src/main.rs']), len(BASE['src/main.rs']))
        warm = self.root / 'warm'
        sync(warm, BASE)
        self.assertEqual(check(warm), (0, []))
        sync(warm, BROKEN, preserve_mtime=True)
        self.assertEqual(check(warm, expect_fresh=True)[0], 0)  # The stale pass a warm lease must prevent.
        self.assertEqual(self.clean(BROKEN), (101, [('E0599', [('src/main.rs', 4)])]))

    def test_receiver_mtimes_and_exact_file_set_match_clean_checks(self):
        warm, other = self.root / 'warm', self.root / 'other'
        sync(other, BASE)
        self.assertEqual(check(other), (0, []))
        renamed = dict(edit(extra_rs=None), **{'src/moved.rs': BASE['src/extra.rs']})
        for name, files, status in (
                ('base', BASE, 0), ('same-size error', BROKEN, 101), ('revert', BASE, 0),
                ('included app.json', edit(app_json='[2]\n'), 101), ('revert again', BASE, 0),
                ('delete', edit(extra_rs=None), 101), ('rename', renamed, 101),
                ('rename with import', dict(renamed, **{'src/main.rs': BASE['src/main.rs'].replace(
                    'extra', 'moved')}), 0)):
            with self.subTest(name):
                sync(warm, files)
                result = check(warm)
                self.assertEqual(result, self.clean(files))
                self.assertEqual(result[0], status)
        self.assertEqual(check(other, expect_fresh=True), (0, []))


if __name__ == '__main__':
    unittest.main()
