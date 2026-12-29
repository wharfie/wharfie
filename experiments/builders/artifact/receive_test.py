import base64
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from unittest.mock import Mock

from receive import HEADER, LOADER, PROGRAM, RECIPE, TARGET, receive


APP = Path(__file__).resolve().parents[3] / 'test/fixtures/apps/builder-count-words'


def sha(data):
    return hashlib.sha256(data).hexdigest()


def b64(data):
    return base64.urlsafe_b64encode(data).decode().rstrip('=')


class Transfer(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dest = Path(tmp.name) / 'moved'
        self.data = Path(os.environ['BUILDER_BINARY']).read_bytes()
        files = ['Cargo.lock', 'Cargo.toml', 'src/app.json', 'src/main.rs']
        manifest = {name: sha((APP / name).read_bytes()) for name in files}
        self.expected = dict(source=sha(json.dumps(manifest, sort_keys=True).encode()),
                             image=os.environ['BUILDER_IMAGE'], recipe=RECIPE, target=TARGET,
                             attempt='a' * 32, submission='build-1')
        self.receipt = dict(self.expected, kind='wharfie.builder.executable.v1',
                            size=len(self.data), sha256=sha(self.data), expires=int(time.time()) + 600)

    def test_rejects_stale_attempt_cancel_and_expiry_during_download(self):
        for changed in [dict(attempt='c' * 32), dict(source='d' * 64), dict(target='arm64'),
                        dict(recipe='count-words/resident-check-v1'), dict(image='b' * 64)]:
            other = self.receipt | changed
            with self.assertRaises(ValueError):
                receive(io.BytesIO(self.data), other, self.expected, lambda: other, self.dest)
        other_winner = dict(self.receipt, sha256=sha(self.data + b'!'))
        for current, clock in [(Mock(side_effect=[self.receipt, None]), time.time),
                               (Mock(side_effect=[self.receipt, other_winner]), time.time),
                               (lambda: self.receipt, Mock(side_effect=[0, self.receipt['expires']]))]:
            with self.assertRaises(ValueError):
                receive(io.BytesIO(self.data), self.receipt, self.expected, current, self.dest, clock)
        self.assertEqual(list(self.dest.parent.iterdir()), [])

    def test_requires_a_private_destination_before_reading_the_stream(self):
        shared = self.dest.parent / 'shared'
        shared.mkdir()
        shared.chmod(0o750)
        stream = io.BytesIO(self.data)
        with self.assertRaisesRegex(ValueError, 'private'):
            receive(stream, self.receipt, self.expected, lambda: self.receipt, shared / 'moved')
        self.assertEqual(stream.tell(), 0)
        self.assertEqual(list(shared.iterdir()), [])

    def test_rejects_directory_replacement_and_cleans_the_original_stage(self):
        private = self.dest.parent / 'private'
        moved = self.dest.parent / 'renamed'
        private.mkdir(mode=0o700)

        def current():
            # Simulate a directory move during the final supervisor lookup.
            staged = list(private.iterdir())
            if staged:
                private.rename(moved)
                private.mkdir(mode=0o700)
                staged[0].write_bytes(b'unverified')
            return self.receipt

        with self.assertRaisesRegex(ValueError, 'directory changed'):
            receive(io.BytesIO(self.data), self.receipt, self.expected, current, private / 'app')
        self.assertEqual(list(moved.iterdir()), [])
        self.assertFalse((private / 'app').exists())
        self.assertEqual([p.read_bytes() for p in private.iterdir()], [b'unverified'])

    def test_bounds_each_read_in_bytes(self):
        stream = Mock()
        oversized = self.data.ljust(65537, b'\0')
        other = dict(self.receipt, size=len(oversized), sha256=sha(oversized))
        stream.read.side_effect = [oversized, b'']
        with self.assertRaisesRegex(ValueError, 'excessive'):
            receive(stream, other, self.expected, lambda: other, self.dest)
        # A buffer element can occupy more than one byte on disk.
        tail = bytes(4)
        other = dict(self.receipt, size=len(self.data) + 1, sha256=sha(self.data + tail))
        source = io.BytesIO(self.data)
        chunks = iter([memoryview(tail).cast('I'), b''])
        stream.read.side_effect = lambda n: source.read(n) or next(chunks)
        with self.assertRaisesRegex(ValueError, 'excessive'):
            receive(stream, other, self.expected, lambda: other, self.dest)
        self.assertEqual(list(self.dest.parent.iterdir()), [])

    def test_rejects_unmappable_executable_segment_with_matching_digest(self):
        header = HEADER.unpack_from(self.data)
        for i in range(header[10]):
            offset = header[5] + i * PROGRAM.size
            segment = PROGRAM.unpack_from(self.data, offset)
            if segment[0] == 1 and segment[1] & 1:
                break
        else:
            self.fail('fixture has no executable PT_LOAD')
        for field, value in [(2, segment[2] ^ 1), (6, (1 << 64) - 1)]:
            changed = list(segment)
            changed[field] = value
            blob = bytearray(self.data)
            PROGRAM.pack_into(blob, offset, *changed)
            other = dict(self.receipt, sha256=sha(blob))
            with self.assertRaisesRegex(ValueError, 'invalid load segment'):
                receive(io.BytesIO(blob), other, self.expected, lambda: other, self.dest)
        self.assertEqual(list(self.dest.parent.iterdir()), [])

    def test_rejects_wrong_bytes_format_and_loader(self):
        self.assertIn(LOADER, self.data)
        # Change only the last byte so the ELF checks cannot mask a missing digest check.
        changed = self.data[:-1] + bytes([self.data[-1] ^ 1])
        for blob in [self.data[:-1], self.data + b'!', changed, bytes(64) + self.data[64:]]:
            with self.assertRaises(ValueError):
                receive(io.BytesIO(blob), self.receipt, self.expected, lambda: self.receipt, self.dest)
        # Even a matching receipt cannot make an out-of-segment ELF64 entry executable.
        bad_entry = self.data[:24] + b'\xff' * 8 + self.data[32:]
        for blob in [bad_entry, self.data.replace(LOADER, b'x' * len(LOADER), 1),
                     self.data[:18] + b'\xb7\x00' + self.data[20:], bytes(len(self.data))]:
            other = dict(self.receipt, sha256=sha(blob))
            with self.assertRaises(ValueError):
                receive(io.BytesIO(blob), other, self.expected, lambda: other, self.dest)
        self.assertEqual(list(self.dest.parent.iterdir()), [])

    def test_relocate_and_replay_on_compatible_ci_target(self):
        def download():
            return receive(io.BytesIO(self.data), self.receipt, self.expected,
                           lambda: self.receipt, self.dest)
        executable = download()
        with self.assertRaises(FileExistsError):
            download()
        root = self.dest.parent / 'data'
        root.mkdir(mode=0o700)
        env = {'PATH': '/nonexistent', 'HOME': str(self.dest.parent), 'WHARFIE_DATA_ROOT': str(root)}

        def call(*args):
            return subprocess.check_output([executable, *args], cwd=self.dest.parent,
                                           env=env, timeout=30, text=True).strip()

        self.assertEqual(call('one', 'two'), '2')
        run = ('wharfie', 'run', '--name', 'first')
        summary = json.loads(call(*run, '--', 'one', 'two'))
        self.assertEqual(summary['output'], 2)
        self.assertEqual(json.loads(call('wharfie', 'output', '--name', 'first')), summary)
        # A fresh execution could give the same count and deterministic IDs.
        # Block new admissions before retrying the retained run.
        paused = json.loads(call('wharfie', 'admission', 'pause', '--if-version', '0', '--json'))
        self.assertEqual(paused['state'], 'PAUSED')
        self.assertEqual(json.loads(call(*run, '--', 'one', 'two')), summary)
        self.assertEqual(call(*run, '--result-only', '--', 'one', 'two'), '2')
        # The fixture has ASCII keys only; match resident/src/native/ids.rs.
        revision = dict(schemaVersion=1, kind='nativeExecutableRevision',
                        manifest=json.loads((APP / 'src/app.json').read_bytes()),
                        executable=dict(algorithm='sha256', value=b64(bytes.fromhex(self.receipt['sha256']))))
        encoded = json.dumps(revision, separators=(',', ':'), sort_keys=True).encode()
        digest = hashlib.sha256(b'wharfie:native-executable-revision:v1\0' + encoded)
        expected = 'wrv1_' + b64(digest.digest())
        self.assertEqual(summary['revisionId'], expected)
        status = json.loads(call('wharfie', 'trigger-status'))
        self.assertEqual(status['inspectingRevisionId'], expected)


if __name__ == '__main__':
    unittest.main()
