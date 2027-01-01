"""Paired ingress records precede admission, including for a replayed ID."""

import io
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from dispatch import encode
from hetzner.ingress import Counted
from hetzner.worker_export import MAX_UPLOADS, ledger_digest, uploads
from supervisor import Supervisor
from worker import sha


class Ingress(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.worker = Counted.__new__(Counted)
        self.worker.root = Path(directory.name)
        self.worker.project = {}
        self.journal = self.worker.root / 'ingress'
        self.journal.touch(mode=0o600)
        receipt = dict(submission='edit-1', digest='c' * 64)
        self.line = (sha(encode(['edit-1', 'c' * 64])) + '\n').encode()
        self.packet = encode(dict(receipt=receipt, request='private', blobs={'private': 'source'}))

    def test_counts_before_admission_without_retaining_source(self):
        def refused(payload):
            self.assertEqual(payload, self.packet)
            self.assertEqual(self.journal.read_bytes(), self.line)
            raise ValueError('simulated refusal')

        with patch.object(Supervisor, 'admit', side_effect=refused), self.assertRaisesRegex(ValueError, 'simulated'):
            self.worker.admit(self.packet)
        with patch.object(Supervisor, 'status', return_value={}), \
                patch.object(Supervisor, 'admit', return_value={}), \
                patch.object(Supervisor, 'wait_inspect', return_value={}):
            control = encode(dict(op='inspect', submission='edit-1', digest='c' * 64))
            for request in (self.packet, control):
                self.worker.exchange(io.BytesIO(request + b'\n'), io.BytesIO())
        self.assertEqual(self.journal.read_bytes(), self.line * 2)
        self.assertEqual(uploads(self.worker.root), [self.line.decode().strip()] * 2)

    def test_replaced_ledger_changes_the_authorized_identity(self):
        db = self.worker.root / 'jobs.sqlite'
        db.touch(mode=0o600)
        before = ledger_digest(self.worker.root)
        db.rename(self.worker.root / 'original')
        db.touch(mode=0o600)
        self.assertNotEqual(ledger_digest(self.worker.root), before)

    def test_missing_incomplete_or_full_journal_stops_admission(self):
        with patch.object(Supervisor, 'admit') as admit:
            self.journal.unlink()
            with self.assertRaises(FileNotFoundError):
                self.worker.admit(self.packet)
            for data in (b'x', self.line * MAX_UPLOADS):
                self.journal.touch(mode=0o600)
                self.journal.write_bytes(data)
                with self.assertRaises(ValueError):
                    self.worker.admit(self.packet)
                self.assertEqual(self.journal.read_bytes(), data)
            admit.assert_not_called()
