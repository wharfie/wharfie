"""Provider-free lifecycle, placement and lost-reply conformance cases."""

import base64
from concurrent.futures import ThreadPoolExecutor
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

from dispatch import check_diagnostics, check_receipt, decode, encode
from host.placement import preflight, probe
from serverless.reservations import Reservations
from supervisor import Supervisor
from worker import CHECK, Evidence, FIXTURE, Ledger, MIB, TARGET, consume, qualify, reconcile, run, sha, submit


PROFILE = dict(destination='SHA256:' + 'b' * 64, image='a' * 64, target=TARGET,
               max_seconds=300, max_bytes=MIB, micros_per_second=1)


class WorkerTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.db = self.root / 'jobs'
        self.ledger = Ledger(self.db, 1)
        self.addCleanup(self.ledger.db.close)
        self.job = self.root / 'job-first'
        (self.job / 'blobs').mkdir(parents=True)
        self.files = {}
        for name in ('Cargo.lock', 'Cargo.toml', 'src/app.json', 'src/main.rs'):
            data = (FIXTURE / name).read_bytes()
            (self.job / 'blobs' / sha(data)).write_bytes(data)
            self.files[name] = dict(sha256=sha(data), mode=420, size=len(data))
        self.expires = int(time.time()) + 600
        self.plan = dict(policy='local-recording-only/locked-source-v1', recipe=CHECK,
                         profile=PROFILE, placement='host-forge', expires=self.expires,
                         manifest=dict(files=self.files, excluded=[],
                                       bytes=sum(item['size'] for item in self.files.values())))
        self.record()

    def record(self):
        request = json.dumps(self.plan).encode()
        (self.job / 'request').write_bytes(request)
        self.receipt = dict(kind='wharfie.builder.job', schemaVersion=1, submission='first',
                            digest=sha(request), placement='host-forge', state='recorded')

    def reserve(self):
        return submit(self.ledger, self.job, self.receipt, PROFILE, 'host-forge')

    def test_identical_plans_cannot_exchange_recordings_or_withdrawals(self):
        other = self.root / 'job-_first'
        shutil.copytree(self.job, other)
        with self.assertRaisesRegex(ValueError, 'wrong receipt'):
            submit(self.ledger, self.job, dict(self.receipt, submission='First'),
                   PROFILE, 'host-forge')
        self.assertIsNone(self.ledger.inspect('First'))
        row = self.reserve()
        (other / 'cancelled').touch()
        with self.assertRaisesRegex(ValueError, 'wrong receipt'):
            submit(self.ledger, other, self.receipt, PROFILE, 'host-forge')
        self.assertEqual(self.ledger.inspect('first'), row)
        (other / 'cancelled').unlink()
        self.ledger.cancel('first', row['attempt'])
        accepted = submit(self.ledger, other, dict(self.receipt, submission='First'),
                          PROFILE, 'host-forge')
        self.assertEqual(accepted['submission'], 'First')

    def test_run_cannot_admit_an_unknown_or_substitute_a_stale_attempt(self):
        self.assertEqual(self.launch('lost')['state'], 'unknown')
        self.assertIsNone(self.ledger.inspect('first'))
        row = self.reserve()
        with self.assertRaisesRegex(ValueError, 'stale'):
            self.launch('lost')
        self.assertEqual(self.ledger.inspect('first'), row)

    def test_profile_limits_must_match_in_type_as_well_as_value(self):
        self.plan['profile'] = dict(PROFILE, max_seconds=1)
        self.record()
        for limit in (True, 1.0):
            with self.assertRaisesRegex(ValueError, 'invalid limit'):
                submit(self.ledger, self.job, self.receipt, dict(PROFILE, max_seconds=limit),
                       'host-forge')
        self.assertIsNone(self.ledger.inspect('first'))

    def test_refusal_is_before_reservation(self):
        self.plan['recipe'] = 'build'
        self.record()
        with self.assertRaises(ValueError):
            self.reserve()
        self.plan['recipe'] = CHECK
        self.files['src/sub/../other.rs'] = self.files['src/main.rs']
        self.record()
        with self.assertRaisesRegex(ValueError, 'unsupported source path'):
            self.reserve()
        del self.files['src/sub/../other.rs']
        self.record()
        (self.job / 'blobs' / self.files['src/main.rs']['sha256']).write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError, 'wrong blob'):
            self.reserve()
        self.assertIsNone(self.ledger.inspect('first'))

    def test_unstageable_name_does_not_strand_a_claim(self):
        self.files['src/' + 'z' * 253 + '.rs'] = self.files['src/main.rs']
        self.plan['manifest']['bytes'] += self.files['src/main.rs']['size']
        self.record()
        with self.assertRaisesRegex(ValueError, 'unsupported source path'):
            self.reserve()
        self.assertIsNone(self.ledger.inspect('first'))

    def test_race_and_lost_responses_across_clients(self):
        gate = threading.Barrier(2)

        def claim(_):
            db = Ledger(self.db, 1)
            try:
                gate.wait(timeout=5)
                row = submit(db, self.job, self.receipt, PROFILE, 'host-forge')
                return row['attempt'], db.claim('first', row['attempt'])
            finally:
                db.db.close()

        with ThreadPoolExecutor(max_workers=2) as pool:
            a, b = pool.map(claim, range(2))
        self.assertEqual(a[0], b[0])
        self.assertEqual(a[1] + b[1], 1)
        self.assertEqual(self.reserve()['state'], 'claimed')
        with self.assertRaisesRegex(ValueError, 'conflict'):
            self.ledger.reserve(dict(self.receipt, digest='0' * 64), self.expires)
        self.ledger.settle('first', 'stale', 'success', stopped=True)
        self.assertEqual(self.reserve()['releases'], 0)
        self.ledger.settle('first', a[0], 'success', stopped=True)
        self.ledger.cancel('first', a[0])
        self.ledger.settle('first', a[0], 'worker-error', stopped=True)
        self.assertEqual(self.reserve()['outcome'], 'success')
        self.assertEqual(self.reserve()['releases'], 1)

    def test_bad_image_target_and_lock_are_separate_preflight_failures(self):
        for status, reason in [(78, 'unsupported-toolchain'), (66, 'unavailable-input'),
                               (124, 'timeout'), (125, 'worker-error')]:
            with patch('worker.subprocess.run', return_value=Mock(returncode=status)), \
                    self.assertRaisesRegex(ValueError, reason):
                qualify(PROFILE['image'])
        self.plan['profile'] = dict(PROFILE, target='aarch64-unknown-linux-gnu')
        self.record()
        with self.assertRaisesRegex(ValueError, 'unsupported target'):
            self.reserve()
        self.plan['profile'] = PROFILE
        data = b'# stale'
        (self.job / 'blobs' / sha(data)).write_bytes(data)
        self.files['Cargo.lock'] = dict(sha256=sha(data), mode=420, size=len(data))
        self.plan['manifest']['bytes'] = sum(entry['size'] for entry in self.files.values())
        self.record()
        with self.assertRaisesRegex(ValueError, 'stale-lock'):
            self.reserve()
        self.assertIsNone(self.ledger.inspect('first'))

    def test_cancel_and_expire_before_start(self):
        attempt = self.reserve()['attempt']
        self.ledger.cancel('first', attempt)
        with patch('worker.subprocess.check_output') as launch:
            result = run(self.ledger, self.job, self.receipt, PROFILE, 'host-forge', attempt, print)
            launch.assert_not_called()
        self.assertEqual(result['state'], 'cancelled')
        next_job = self.ledger.reserve(dict(self.receipt, submission='second'), self.expires)
        with patch('worker.time.time', return_value=self.expires):
            self.assertFalse(self.ledger.claim('second', next_job['attempt']))
        self.assertEqual(self.ledger.inspect('second')['state'], 'expired')

    def test_lost_reply_and_delayed_visibility_never_authorize_another_start(self):
        lookup = lambda: reconcile(self.ledger, 'first', self.receipt['digest'])
        self.assertEqual(lookup()['state'], 'unknown')
        row = self.reserve()
        attempt = row['attempt']
        self.assertTrue(self.ledger.claim('first', attempt))
        with patch.object(self.ledger, 'inspect', return_value=None):
            self.assertEqual(lookup()['state'], 'unknown')
        self.assertEqual(lookup()['attempt'], attempt)
        self.assertFalse(self.ledger.claim('first', attempt))
        with self.assertRaisesRegex(ValueError, 'stale'):
            reconcile(self.ledger, 'first', row['digest'], 'stale')
        self.ledger.settle('first', attempt, 'success', stopped=True)
        self.assertEqual(lookup()['outcome'], 'success')

    def launch(self, attempt):
        with patch('worker.os.getuid', return_value=1000):
            return run(self.ledger, self.job, self.receipt, PROFILE, 'host-forge', attempt, print)

    def test_expired_queued_job_does_not_hold_the_slot(self):
        attempt = self.reserve()['attempt']
        second = dict(self.receipt, submission='second')
        with patch('worker.time.time', return_value=self.expires):
            self.assertEqual(self.ledger.reserve(second, self.expires + 600)['state'], 'queued')
            self.assertFalse(self.ledger.claim('first', attempt))
        row = self.ledger.inspect('first')
        self.assertEqual((row['state'], row['releases']), ('expired', 1))

    def test_native_withdrawal_releases_a_queued_job(self):
        attempt = self.reserve()['attempt']
        (self.job / 'cancelled').touch()
        with patch('worker.subprocess.check_output') as docker:
            result = self.launch(attempt)
            docker.assert_not_called()
        self.assertEqual((result['state'], result['releases']), ('cancelled', 1))

    def test_native_withdrawal_racing_the_claim_never_launches(self):
        attempt = self.reserve()['attempt']
        claim = self.ledger.claim

        def withdraw_then_claim(*args):
            (self.job / 'cancelled').touch()
            return claim(*args)

        with patch.object(self.ledger, 'claim', side_effect=withdraw_then_claim), \
                patch('worker.subprocess.check_output') as docker:
            result = self.launch(attempt)
            docker.assert_not_called()
        self.assertEqual((result['state'], result['releases']), ('cancelled', 1))

    def test_native_withdrawal_wins_over_a_later_success(self):
        attempt = self.reserve()['attempt']

        def finish(*_):
            (self.job / 'cancelled').touch()
            return 'success'

        with patch('worker.subprocess.check_output', return_value='c' * 64 + '\n'), \
                patch('worker.subprocess.Popen'), patch('worker.consume', side_effect=finish):
            result = self.launch(attempt)
        self.assertEqual((result['state'], result['outcome'], result['releases']),
                         ('cancelled', None, 1))

    def test_withdrawal_during_container_creation_prevents_start(self):
        attempt = self.reserve()['attempt']

        def create_or_remove(command, **_):
            if command[1] == 'create':
                (self.job / 'cancelled').touch()
            return 'c' * 64

        with patch('worker.subprocess.check_output', side_effect=create_or_remove) as docker, \
                patch('worker.subprocess.Popen') as launch:
            result = self.launch(attempt)
        launch.assert_not_called()
        self.assertEqual([args[0][1] for args, _ in docker.call_args_list], ['create', 'rm'])
        self.assertEqual(result['state'], 'cancelled')

    def test_expiry_during_creation_requires_removal_without_start(self):
        attempt = self.reserve()['attempt']

        def create_or_remove(command, **_):
            if command[1] == 'create':
                clock.return_value = self.expires
            self.assertEqual(self.ledger.inspect('first')['releases'], 0)
            return 'c' * 64

        with patch('worker.time.time', return_value=self.expires - 1) as clock, \
                patch('worker.subprocess.check_output', side_effect=create_or_remove) as docker, \
                patch('worker.subprocess.Popen') as launch:
            result = self.launch(attempt)
        launch.assert_not_called()
        self.assertEqual([args[0][1] for args, _ in docker.call_args_list], ['create', 'rm'])
        self.assertEqual((result['state'], result['outcome'], result['releases']),
                         ('expired', None, 1))

    def test_withdrawal_before_settlement_beats_success(self):
        attempt = self.reserve()['attempt']
        settle = self.ledger.settle

        def withdraw_then_settle(*args, **kwargs):
            (self.job / 'cancelled').touch()
            return settle(*args, **kwargs)

        with patch('worker.subprocess.check_output', return_value='c' * 64), \
                patch('worker.subprocess.Popen'), patch('worker.consume', return_value='success'), \
                patch.object(self.ledger, 'settle', side_effect=withdraw_then_settle):
            result = self.launch(attempt)
        self.assertEqual((result['state'], result['outcome'], result['releases']),
                         ('cancelled', None, 1))

    def test_unreadable_cancellation_fence_cannot_certify_success(self):
        attempt = self.reserve()['attempt']
        marker = self.job / 'cancelled'
        lstat = os.lstat
        unavailable = False

        def lookup(path, *args, **kwargs):
            if unavailable and path == marker:
                raise PermissionError('spool unavailable')
            return lstat(path, *args, **kwargs)

        def finish(*_):
            nonlocal unavailable
            marker.touch()
            unavailable = True
            return 'success'

        with patch('worker.os.lstat', side_effect=lookup), \
                patch('worker.subprocess.check_output', return_value='c' * 64), \
                patch('worker.subprocess.Popen'), patch('worker.consume', side_effect=finish):
            result = self.launch(attempt)
        self.assertEqual((result['state'], result['outcome'], result['releases']),
                         ('complete', 'worker-error', 1))

    def test_stop_or_expiry_during_staging_prevents_create_and_cleans_first(self):
        write = Path.write_bytes
        for stop in ('native', 'ledger', 'expiry'):
            with self.subTest(stop):
                attempt = self.fresh(stop)
                staged = []

                def stage(path, data):
                    staged.append(path)
                    if stop == 'native':
                        (self.job / 'cancelled').touch()
                    elif stop == 'ledger':
                        self.ledger.cancel('first', attempt)
                    else:
                        clock.return_value = self.expires
                    self.assertEqual(self.ledger.inspect('first')['releases'], 0)
                    return write(path, data)

                settle = self.ledger.settle

                def after_cleanup(*args, **kwargs):
                    self.assertFalse(staged[0].parent.exists())
                    return settle(*args, **kwargs)

                with patch('worker.time.time', return_value=self.expires - 1) as clock, \
                        patch('worker.Path.write_bytes', autospec=True, side_effect=stage), \
                        patch.object(self.ledger, 'settle', side_effect=after_cleanup), \
                        patch('worker.subprocess.check_output', side_effect=TimeoutError) as create:
                    row = self.launch(attempt)
                create.assert_not_called()
                (self.job / 'cancelled').unlink(missing_ok=True)
                expected = 'expired' if stop == 'expiry' else 'cancelled'
                self.assertEqual((row['state'], row['outcome'], row['releases']), (expected, None, 1))

    def test_failed_source_cleanup_keeps_the_slot(self):
        attempt = self.reserve()['attempt']
        with tempfile.TemporaryDirectory() as directory, \
                patch('worker.tempfile.TemporaryDirectory') as staging, \
                patch('worker.subprocess.check_output', return_value='c' * 64), \
                patch('worker.subprocess.Popen'), patch('worker.consume', return_value='success'):
            staging.return_value.__enter__.return_value = directory
            staging.return_value.__exit__.side_effect = OSError('cleanup failed')
            with self.assertRaisesRegex(OSError, 'cleanup failed'):
                self.launch(attempt)
        row = self.ledger.inspect('first')
        self.assertEqual((row['state'], row['outcome'], row['releases']), ('claimed', None, 0))

    def fresh(self, name):
        self.ledger = Ledger(self.root / name, 1)
        self.addCleanup(self.ledger.db.close)
        return self.reserve()['attempt']

    def fail_staging(self, attempt, during=lambda: None, before_settle=lambda: None):
        """Fail the second write, so a partial source copy must be removed first."""
        write = Path.write_bytes
        settle = self.ledger.settle
        written = []

        def fail(path, data):
            written.append(path)
            if len(written) == 1:
                return write(path, data)
            self.assertTrue(written[0].exists())
            self.assertEqual(self.ledger.inspect('first')['releases'], 0)
            during()
            raise OSError('disk full')

        def settle_after_cleanup(*args, **kwargs):
            self.assertFalse(written[0].parent.exists())
            self.assertEqual(self.ledger.inspect('first')['releases'], 0)
            before_settle()
            return settle(*args, **kwargs)

        with patch('worker.Path.write_bytes', autospec=True, side_effect=fail), \
                patch.object(self.ledger, 'settle', side_effect=settle_after_cleanup) as settled, \
                patch('worker.subprocess.check_output') as docker, \
                patch('worker.subprocess.Popen') as launch, \
                self.assertRaisesRegex(OSError, 'disk full'):
            self.launch(attempt)
        self.assertEqual(len(written), 2)
        docker.assert_not_called()
        launch.assert_not_called()
        settled.assert_called_once()
        return self.ledger.inspect('first')

    def test_failed_staging_releases_the_slot_once_without_docker(self):
        attempt = self.reserve()['attempt']
        row = self.fail_staging(attempt)
        self.assertEqual((row['state'], row['outcome'], row['releases']),
                         ('complete', 'worker-error', 1))
        with patch('worker.subprocess.check_output') as docker:
            self.assertEqual(self.launch(attempt), row)
            docker.assert_not_called()
        second = self.ledger.reserve(dict(self.receipt, submission='second'), self.expires)
        self.assertEqual(second['state'], 'queued')
        self.assertNotEqual(second['attempt'], attempt)
        with self.assertRaisesRegex(ValueError, 'unavailable'):
            self.ledger.reserve(dict(self.receipt, submission='third'), self.expires)

    def test_cancellation_racing_a_staging_failure_wins(self):
        marker = self.job / 'cancelled'
        for name, races in [
            ('native', lambda _: dict(during=marker.touch)),
            ('ledger', lambda attempt: dict(during=lambda: self.ledger.cancel('first', attempt))),
            ('late', lambda _: dict(before_settle=marker.touch)),
        ]:
            with self.subTest(name):
                attempt = self.fresh(name)
                row = self.fail_staging(attempt, **races(attempt))
                marker.unlink(missing_ok=True)
                self.assertEqual((row['state'], row['outcome'], row['releases']),
                                 ('cancelled', None, 1))
                second = self.ledger.reserve(dict(self.receipt, submission='second'), self.expires)
                self.assertEqual(second['state'], 'queued')

    def test_unreadable_withdrawal_after_claim_does_not_strand_the_slot(self):
        attempt = self.reserve()['attempt']
        claim = self.ledger.claim

        def withdraw_and_lose_request(*args):
            result = claim(*args)
            (self.job / 'cancelled').touch()
            (self.job / 'request').unlink()
            return result

        with patch.object(self.ledger, 'claim', side_effect=withdraw_and_lose_request), \
                patch('worker.subprocess.check_output') as docker, \
                self.assertRaises(FileNotFoundError):
            self.launch(attempt)
        docker.assert_not_called()
        row = self.ledger.inspect('first')
        self.assertEqual((row['state'], row['outcome'], row['releases']), ('cancelled', None, 1))

    def test_failure_to_create_the_staging_directory_releases_the_slot(self):
        attempt = self.reserve()['attempt']
        with patch('worker.tempfile.TemporaryDirectory', side_effect=OSError('no space')), \
                patch('worker.subprocess.check_output') as docker, \
                self.assertRaisesRegex(OSError, 'no space'):
            self.launch(attempt)
        docker.assert_not_called()
        row = self.ledger.inspect('first')
        self.assertEqual((row['state'], row['outcome'], row['releases']),
                         ('complete', 'worker-error', 1))

    def test_failed_cleanup_after_failed_staging_keeps_the_slot(self):
        attempt = self.reserve()['attempt']
        with tempfile.TemporaryDirectory() as directory, \
                patch('worker.tempfile.TemporaryDirectory') as staging, \
                patch('worker.Path.write_bytes', side_effect=OSError('disk full')), \
                patch('worker.subprocess.check_output') as docker:
            staging.return_value.__enter__.return_value = directory
            staging.return_value.__exit__.side_effect = OSError('cleanup failed')
            with self.assertRaisesRegex(OSError, 'cleanup failed') as raised:
                self.launch(attempt)
        self.assertEqual(str(raised.exception.__context__), 'disk full')
        docker.assert_not_called()
        row = self.ledger.inspect('first')
        self.assertEqual((row['state'], row['outcome'], row['releases']), ('claimed', None, 0))
        with self.assertRaisesRegex(ValueError, 'unavailable'):
            self.ledger.reserve(dict(self.receipt, submission='second'), self.expires)

    def test_unknown_create_or_removal_reply_keeps_the_slot(self):
        for name, replies in [('lost-create', [TimeoutError()]),
                              ('unknown-container', ['not an id\n']),
                              ('unknown-removal', ['c' * 64, 'd' * 64])]:
            with self.subTest(name):
                attempt = self.fresh(name)
                with patch('worker.subprocess.check_output', side_effect=replies) as docker, \
                        patch('worker.subprocess.Popen'), \
                        patch('worker.consume', return_value='success'), \
                        self.assertRaises((TimeoutError, ValueError)):
                    self.launch(attempt)
                self.assertEqual(docker.call_count, len(replies))
                row = self.ledger.inspect('first')
                self.assertEqual((row['state'], row['outcome'], row['releases']),
                                 ('claimed', None, 0))

    def test_failed_removal_keeps_the_slot(self):
        attempt = self.reserve()['attempt']
        with patch('worker.subprocess.check_output', side_effect=['c' * 64 + '\n', TimeoutError()]), \
                patch('worker.subprocess.Popen'), patch('worker.consume', return_value='success'), \
                self.assertRaises(TimeoutError):
            self.launch(attempt)
        row = self.ledger.inspect('first')
        self.assertEqual((row['state'], row['releases']), ('claimed', 0))

    def test_root_refusal_is_before_claim(self):
        attempt = self.reserve()['attempt']
        with patch('worker.os.getuid', return_value=0), \
                self.assertRaisesRegex(ValueError, 'unprivileged'):
            run(self.ledger, self.job, self.receipt, PROFILE, 'host-forge', attempt, print)
        self.assertEqual(self.ledger.inspect('first')['state'], 'queued')

    def test_stop_requested_keeps_slot_until_all_descendants_gone(self):
        attempt = self.reserve()['attempt']
        self.assertTrue(self.ledger.claim('first', attempt))
        self.assertEqual(self.ledger.cancel('first', attempt)['state'], 'stopping')
        with self.assertRaises(ValueError):
            self.ledger.settle('first', attempt, 'success', stopped=False)
        second = dict(self.receipt, submission='second')
        with self.assertRaisesRegex(ValueError, 'unavailable'):
            self.ledger.reserve(second, self.expires)
        result = self.ledger.settle('first', attempt, 'success', stopped=True)
        self.assertEqual(result['state'], 'cancelled')
        self.assertIsNone(result['outcome'])
        self.assertNotEqual(self.ledger.reserve(second, self.expires)['attempt'], attempt)

    def test_drain_cancels_the_queue_and_cannot_undo_revocation(self):
        attempt = self.reserve()['attempt']
        self.ledger.retire()
        self.assertFalse(self.ledger.claim('first', attempt))
        row = self.reserve()
        self.assertEqual((row['state'], row['releases']), ('cancelled', 1))
        self.ledger.retire(revoke=True)
        self.ledger.retire()
        state = self.ledger.db.execute('SELECT state FROM policy').fetchone()[0]
        self.assertEqual(state, 'revoked')
        self.assertEqual(self.reserve(), row)

    def test_drain_then_revoke(self):
        attempt = self.reserve()['attempt']
        self.assertTrue(self.ledger.claim('first', attempt))
        self.ledger.retire()
        self.assertEqual(self.reserve()['state'], 'claimed')
        self.ledger.retire(revoke=True)
        self.assertEqual(self.reserve()['state'], 'stopping')
        self.ledger.settle('first', attempt, 'timeout', stopped=True)
        with self.assertRaisesRegex(ValueError, 'unavailable'):
            self.ledger.reserve(dict(self.receipt, submission='next'), self.expires)

    def test_finish_alone_cannot_certify_the_selected_binary(self):
        proof = Evidence(self.reserve(), self.plan['manifest'], print)
        proof.observe(b'{"reason":"build-finished","success":true}')
        self.assertEqual(proof.result(0), 'worker-error')

    def test_only_current_target_output_can_certify_success(self):
        target = dict(kind=['bin'], crate_types=['bin'], name='count-words',
                      src_path='/source/src/main.rs')
        output = f'/work/target/{TARGET}/debug/'
        event = dict(reason='compiler-artifact', target=target, features=['resident'],
                     fresh=False, filenames=[output + 'deps/libcount_words-123.rmeta'])
        for change in [dict(fresh=True), dict(features=[]),
                       dict(filenames=[output + '../release/other.rmeta'])]:
            proof = Evidence(self.reserve(), self.plan['manifest'], print)
            with self.assertRaisesRegex(ValueError, 'wrong output'):
                proof.observe(json.dumps(event | change))
        proof = Evidence(self.reserve(), self.plan['manifest'], print)
        proof.observe(json.dumps(event))
        proof.observe(b'{"reason":"build-finished","success":true}')
        self.assertEqual(proof.result(0), 'success')
        self.assertEqual(proof.result(101), 'worker-error')
        for fresh in (False, True):
            proof = Evidence(self.reserve(), self.plan['manifest'], print, seeded=True)
            proof.observe(json.dumps(dict(reason='compiler-artifact', fresh=fresh,
                                          target=dict(kind=['lib'], name='wharfie_app'))))
            proof.observe(json.dumps(event))
            proof.observe(b'{"reason":"build-finished","success":true}')
            self.assertEqual(proof.result(0), 'success' if fresh else 'worker-error')

    def test_target_failure_without_primary_source_evidence_is_not_a_compile_error(self):
        target = dict(kind=['bin'], name='count-words', src_path='/source/src/main.rs')
        for spans in [[], [dict(file_name='/work/tmp/out', is_primary=True)],
                      [dict(file_name='src/main.rs', is_primary=False)]]:
            emitted = []
            proof = Evidence(self.reserve(), self.plan['manifest'], emitted.append)
            proof.observe(json.dumps(dict(
                reason='compiler-message', target=target,
                message=dict(level='error', message='failed to write metadata', spans=spans))))
            proof.observe(b'{"reason":"build-finished","success":false}')
            self.assertEqual(proof.result(101), 'worker-error')
            self.assertEqual(emitted, [])

    def test_incomplete_or_overlong_output_cannot_certify_a_check(self):
        process = Mock()
        proof = Mock(timing=None)
        with patch('worker.selectors.DefaultSelector'), \
                patch('worker.os.read', side_effect=[b'{"reason":', b'']), \
                self.assertRaisesRegex(ValueError, 'truncated output'):
            consume(process, proof, lambda: False, 30)
        with patch('worker.selectors.DefaultSelector'), \
                patch('worker.os.read', side_effect=[b'x' * 65536] * 64 + [b'\n']):
            self.assertEqual(consume(process, proof, lambda: False, 30), 'output-limit')
        with patch('worker.selectors.DefaultSelector'), \
                patch('worker.time.monotonic', side_effect=[0, 41]):
            self.assertEqual(consume(process, proof, lambda: False, 30), 'timeout')
        proof.result.assert_not_called()
        process.wait.assert_not_called()

    def test_recorded_library_error_is_a_mapped_compile_error(self):
        # Cargo infers this target from src/lib.rs and checks it before the binary.
        manifest = dict(self.plan['manifest'],
                        files=self.files | {'src/lib.rs': self.files['src/main.rs']})
        span = dict(file_name='src/lib.rs', is_primary=True, line_start=3, column_start=5)
        for path, outcome, mapped in [('/source/src/lib.rs', 'compile-error', ['src/lib.rs']),
                                      ('/work/cargo/dep/src/lib.rs', 'worker-error', [])]:
            emitted = []
            proof = Evidence(self.reserve(), manifest, emitted.append)
            proof.observe(json.dumps(dict(
                reason='compiler-message',
                target=dict(kind=['lib'], name='count_words', src_path=path),
                message=dict(level='error', message='mismatched types',
                             code=dict(code='E0308'), spans=[span]))))
            proof.observe(b'{"reason":"build-finished","success":false}')
            self.assertEqual(proof.result(101), outcome)
            self.assertEqual([item['path'] for item in emitted], mapped)

    def test_host_requires_pinned_identity_and_capabilities(self):
        cap = dict(protocol=1, state='accepting', slots=2, architecture='x86_64', system='Linux',
                   placement='host-forge', profile=PROFILE, recipes=[CHECK], cargo='1.100.1',
                   target=TARGET, image=PROFILE['image'], recipe=CHECK, isolation='private-no-network-v1',
                   rust='1.100.1', gcc='13.3.0', glibc='2.39')
        pin = bytes.fromhex('b' * 64)
        self.assertFalse(preflight('forge', self.plan, pin, cap)['sourceTransferred'])
        for wrong in [dict(protocol=True), dict(architecture='arm64'), dict(state='draining'),
                      dict(state='revoked'), dict(slots=0), dict(image='1' * 64), dict(cargo='old'),
                      dict(placement='host-other'), dict(profile=dict(PROFILE, max_seconds=2)),
                      dict(profile=dict(PROFILE, micros_per_second=True)), dict(recipes=[]),
                      dict(recipes=CHECK)]:
            with self.assertRaises(ValueError):
                preflight('forge', self.plan, pin, cap | wrong)
        with self.assertRaises(ValueError):
            preflight('forge', self.plan, bytes(32), cap)

        # Exercise the source-free probe with a dummy public key and an offline port.
        blob = b'\0\0\0\x0bssh-ed25519\0\0\0\x20' + bytes(32)
        key = 'ssh-ed25519 ' + base64.b64encode(blob).decode()
        args = ('builder.invalid', 'worker', self.root / 'identity', key)
        fingerprint = base64.b64encode(bytes.fromhex(sha(blob))).decode().rstrip('=')
        plan = dict(self.plan, profile=dict(PROFILE, destination='SHA256:' + fingerprint))
        cap['profile'] = plan['profile']
        port = Mock(return_value=Mock(stdout=json.dumps(cap).encode()))
        observed, answer = probe(*args, call=port)
        command = port.call_args.args[0]
        for option in ('IdentityAgent=none', 'ClearAllForwardings=yes', 'ForwardAgent=no',
                       'StrictHostKeyChecking=yes'):
            self.assertIn(option, command)
        self.assertEqual(command[-1], 'wharfie-builder-host capabilities --json')
        self.assertFalse(preflight('forge', plan, observed, answer)['sourceTransferred'])
        port.return_value.stdout = b' ' * 4097
        with self.assertRaisesRegex(ValueError, 'oversized'):
            probe(*args, call=port)
        for name in ('with space', 'with%percent', 'with"quote', 'with${HOME}'):
            with self.subTest(name=name), patch('host.placement.tempfile.TemporaryDirectory') as directory, \
                    self.assertRaisesRegex(ValueError, 'unsafe temporary directory'):
                directory.return_value.__enter__.return_value = str(self.root / name)
                probe(*args, call=port)

    def test_only_a_proven_non_dispatch_can_release_the_budget_at_expiry(self):
        region = '111111111111/us-east-1'
        plan = dict(self.plan, placement='serverless',
                    profile=dict(PROFILE, destination=region, max_seconds=60))
        request = json.dumps(plan).encode()
        budget = Reservations(self.root / 'budget', region, 1, 60, 60, 60, 1)
        self.addCleanup(budget.db.close)
        start = Mock(return_value='next-build')
        ambiguous = request.replace(b'"max_seconds": 60', b'"max_seconds": 900, "max_seconds": 60')
        with self.assertRaisesRegex(ValueError, 'ambiguous'):
            budget.submit('ambiguous', ambiguous, start)
        with patch('serverless.reservations.time.time', side_effect=[self.expires - 1, self.expires]), \
                self.assertRaisesRegex(ValueError, 'expired'):
            budget.submit('first', request, start)
        replay = budget.submit('first', request, start)
        self.assertEqual((replay['status'], replay['micros']), ('expired', 0))
        start.assert_not_called()
        self.assertEqual(budget.submit('next', request, start)['status'], 'accepted')
        start.assert_called_once()

    def test_unknown_cloud_launch_is_never_reissued_or_refunded(self):
        region = '111111111111/us-east-1'
        plan = dict(self.plan, placement='serverless',
                    profile=dict(PROFILE, destination=region, max_seconds=61))
        request = json.dumps(plan).encode()
        args = (self.root / 'budget', region, 1, 180, 60, 60, 1)
        original = Reservations(*args)
        start = Mock(side_effect=TimeoutError())
        with patch('serverless.reservations.time.time', return_value=self.expires), \
                self.assertRaisesRegex(ValueError, 'expired'):
            original.submit('first', request, start)
        start.assert_not_called()
        self.assertIsNone(original.inspect('first'))
        with self.assertRaises(TimeoutError):
            original.submit('first', request, start)
        original.db.close()
        recovered = Reservations(*args)
        self.addCleanup(recovered.db.close)
        # A lost reply can still be joined after the plan expires.
        with patch('serverless.reservations.time.time', return_value=self.expires):
            row = recovered.submit('first', request, start)
        self.assertEqual((row['status'], row['micros']), ('unknown', 120))
        with self.assertRaises(ValueError):
            recovered.submit('second', request, start)
        with self.assertRaises(ValueError):
            recovered.reconcile('first', 'other', row['digest'], 'id')
        recovered.reconcile('first', row['dispatch'], row['digest'], 'id')
        with self.assertRaises(ValueError):
            recovered.settle('first', 'id', False)
        recovered.settle('first', 'id', True)
        with self.assertRaises(ValueError):
            recovered.submit('second', request, start)
        start.assert_called_once_with(row['dispatch'], row['digest'])

    def test_racing_dispatches_cannot_double_spend_a_slot_or_allowance(self):
        region = '111111111111/us-east-1'
        plan = dict(self.plan, placement='serverless',
                    profile=dict(PROFILE, destination=region, max_seconds=61))
        request = json.dumps(plan).encode()
        for slots, budget in [(1, 240), (2, 180)]:
            args = (self.root / f'budget-{slots}', region, slots, budget, 60, 60, 1)
            Reservations(*args).db.close()
            gate = threading.Barrier(2)
            start = Mock(return_value='only-build')

            def send(key):
                db = Reservations(*args)
                try:
                    gate.wait(timeout=5)
                    return db.submit(key, request, start)['status']
                except ValueError as error:
                    return str(error)
                finally:
                    db.db.close()

            with ThreadPoolExecutor(max_workers=2) as pool:
                results = list(pool.map(send, ['one', 'two']))
            self.assertCountEqual(results, ['accepted', 'slot or compute allowance exhausted'])
            start.assert_called_once()


class RegisteredCheck(unittest.TestCase):
    """Real service database, wire packets and worker. Only the container CLI is simulated."""

    recipe = 'marginal-intelligence/mi-check-v2'
    policy = 'operator-dispatch/registered-source-v2'
    seed = 'e' * 64
    module = 'dispatcher/src/new_subdir/nested-2.rs'
    target = dict(kind=['bin'], name='mi', crate_types=['bin'], edition='2024',
                  src_path='/source/dispatcher/src/main.rs')
    output = f'/work/target/{TARGET}/debug/build/marginal-intelligence/abc123/out/libmi-abc123.rmeta'

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.source = {'Cargo.toml': b'approved manifest\r\n', 'Cargo.lock': b'approved lock\n',
                       'dispatcher/crew.example.json': b'{}', 'dispatcher/src/main.rs': b'fn main() {}',
                       self.module: b'pub fn nested() {}'}
        self.project = dict(package='marginal-intelligence', bin='mi',
                            manifest=sha(self.source['Cargo.toml']), lock=sha(self.source['Cargo.lock']))
        self.config = dict(placement='host-mi', profile=PROFILE, project=self.project, slots=1,
                           builds=False)
        self.expires = int(time.time()) + 600
        self.service = self.start('cold', self.config)

    def start(self, name, config, **options):
        root = self.root / name
        root.mkdir(mode=0o700)
        (root / 'config.json').write_bytes(encode(config))
        service = Supervisor(root, initialize=True, **options)
        self.addCleanup(service.db.close)
        service.db.execute("UPDATE service SET engine='original'")
        service.tick()
        return service

    def packet(self, key='Edit', source=None, **changes):
        source = self.source if source is None else source
        files = {p: dict(sha256=sha(data), mode=0o644, size=len(data))
                 for p, data in sorted(source.items())}
        manifest = dict(files=files, excluded=[sha(b'[]')], bytes=sum(map(len, source.values())))
        plan = dict(recipe=self.recipe, policy=self.policy, placement='host-mi', project=self.project,
                    profile=PROFILE, manifest=manifest, expires=self.expires)
        request = encode(plan | changes)
        receipt = dict(kind='wharfie.builder.job', schemaVersion=1, submission=key, placement='host-mi',
                       digest=sha(request), state='recorded')
        return encode(dict(request=request.decode(), receipt=receipt,
                           blobs={sha(b): base64.b64encode(b).decode() for b in source.values()}))

    def control(self, row, op):
        body = dict(op=op, submission=row['submission'], digest=row['digest'], attempt=None)
        reply = io.BytesIO()
        self.service.exchange(io.BytesIO(encode(body) + b'\n'), reply)
        greeting, result = map(decode, reply.getvalue().splitlines())
        self.assertEqual(greeting, self.service.status())
        return result

    def test_only_registered_inspection_spends_the_quiet_wait_budget(self):
        queued = self.service.admit(self.packet())
        legacy = self.config.copy()
        del legacy['project']
        old = self.start('legacy', legacy)
        other = old.ledger.reserve(decode(self.packet())['receipt'], self.expires)

        def advance(delay):
            self.assertFalse(self.service.db.in_transaction)
            self.assertGreater(delay, 0)
            self.assertLessEqual(delay, .05)
            clock.return_value += delay
            self.assertLessEqual(clock.return_value, 4)

        with patch('supervisor.time.monotonic', return_value=0.0) as clock, \
                patch('supervisor.time.sleep', side_effect=advance) as sleep:
            self.assertEqual(self.control(queued, 'inspect'), dict(queued, diagnostics=[]))
            self.assertEqual(clock.return_value, 4)
            sleep.reset_mock()
            self.assertEqual(self.control(queued, 'cancel')['state'], 'cancelled')
            self.service = old
            self.assertEqual(self.control(other, 'inspect'), dict(other, diagnostics=[]))
            sleep.assert_not_called()

    def test_strict_service_identity_and_no_downgrade(self):
        invalid = [dict(project=p) for p in (None, {}, dict(self.project, extra=1),
                   dict(self.project, package='other'), dict(self.project, bin='count-words'),
                   dict(self.project, manifest='A' * 64), dict(self.project, lock=None))]
        invalid += [dict(builds=True), dict(profile=dict(PROFILE, project=self.project)),
                    dict(schemaVersion=2)]
        for i, changes in enumerate(invalid):
            with self.subTest(changes=changes), self.assertRaisesRegex(ValueError, 'bad host policy'):
                self.start(str(i), self.config | changes)
            self.assertFalse((self.root / str(i) / 'jobs.sqlite').exists())
        v1 = self.config.copy()
        del v1['project']
        with self.assertRaises(ValueError):
            self.start('old', v1).admit(self.packet())
        config = self.service.root / 'config.json'
        for different in (v1, dict(self.config, project=dict(self.project, lock='f' * 64))):
            config.write_bytes(encode(different))
            with self.assertRaisesRegex(ValueError, 'wrong service policy'):
                Supervisor(self.service.root)

    def test_invalid_requests_never_reserve_or_fence_even_when_full(self):
        self.service.admit(self.packet('Occupant'))
        invalid = [self.packet(**change) for change in (
            dict(policy='operator-dispatch/locked-source-v1'), dict(recipe=CHECK),
            dict(recipe='count-words/resident-build-v1'), dict(placement='host-other'),
            dict(project=None), dict(project=dict(self.project, manifest='c' * 64)),
            dict(project=dict(self.project, extra='field')), dict(profile=dict(PROFILE, max_seconds=True)),
            dict(seed=self.seed), dict(expires=self.expires - 1000), dict(expires=2**40),
            dict(command='build'))]
        packet = decode(self.packet())
        plan = decode(packet['request'])
        del plan['project']
        for request in (encode(plan), packet['request'].replace('"bin":', '"bin":"mi","bin":').encode()):
            invalid.append(encode(dict(packet, request=request.decode(),
                                       receipt=dict(packet['receipt'], digest=sha(request)))))
        invalid.append(encode(dict(packet, blobs=packet['blobs'] | {sha(b''): ''})))
        invalid.append(encode(dict(packet, receipt=dict(packet['receipt'], schemaVersion=2))))
        for path in ('Cargo.toml', 'Cargo.lock', 'dispatcher/src/main.rs', 'dispatcher/crew.example.json'):
            invalid.append(self.packet(source={k: b for k, b in self.source.items() if k != path}))
        for path in ('Cargo.toml', 'Cargo.lock', 'src/app.json', 'src/main.rs', 'tests/dispatcher.rs',
                     'local/crew.json', 'dispatcher/crew.json', 'build.rs', '.cargo/config.toml',
                     'rust-toolchain', 'dispatcher/src/../foo.rs', 'dispatcher/src/.hidden.rs',
                     'dispatcher/src/New_Subdir/different.rs', 'dispatcher/src/a.b/mod.rs',
                     'dispatcher/src/credentials.rs', 'dispatcher/src/' + 'a/' * 30 + 'm.rs',
                     'dispatcher/src/' + 'x' * 253 + '.rs'):
            invalid.append(self.packet(source=self.source | {path: b'changed'}))
        for i, data in enumerate(invalid):
            with self.subTest(case=i), self.assertRaises(ValueError):
                self.service.admit(data)
        self.service.db.execute('UPDATE service SET heartbeat=0')
        with self.assertRaisesRegex(ValueError, 'inactive'):
            self.service.admit(self.packet())
        self.assertIsNone(self.service.ledger.inspect('Edit'))

    def test_lease_cutoff_survives_restart_and_does_not_depend_on_timer_delivery(self):
        cutoff = self.expires - 300
        original = self.start('leased', self.config, admit_until=cutoff)
        packet = self.packet()
        row = original.admit(packet)
        self.service = Supervisor(original.root)
        self.addCleanup(self.service.db.close)
        with patch('supervisor.time.time', return_value=cutoff - 1) as clock:
            self.service.tick()
            self.assertEqual(self.service.status()['state'], 'accepting')
            clock.return_value = cutoff
            self.assertEqual(self.service.status()['state'], 'draining')
            # Even on an already-open channel, neither admission nor a new
            # busy fence is permitted. Existing IDs still reconcile.
            with self.assertRaisesRegex(ValueError, 'inactive'):
                self.service.admit(self.packet('Late'))
            self.assertEqual(self.service.admit(packet), row)
            self.assertEqual(self.control(row, 'cancel')['state'], 'cancelled')
            with self.assertRaisesRegex(ValueError, 'inactive'):
                self.service.admit(self.packet('Late'))
            self.assertIsNone(self.service.ledger.inspect('Late'))

    def test_module_limits_include_the_dispatcher_prefix(self):
        prefix = 'dispatcher/src/'
        deepest = prefix + 'x/' * 29 + '_ok.rs'
        wide = prefix + 'd' * 255 + '/'
        longest = wide + 'e' * 240 + '/' + 'f' * 252 + '.rs'
        for bad in (wide + 'e' * 241 + '/m.rs', prefix + 'x/' * 30 + 'm.rs',
                    prefix + 'd' * 256 + '/m.rs', prefix + 'f' * 253 + '.rs'):
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, 'unsupported source path'):
                self.service.admit(self.packet(source=self.source | {bad: b''}))
        packet = self.packet(source=self.source | {deepest: b'', longest: b''})
        self.assertEqual(self.service.admit(packet)['state'], 'queued')

    def test_race_last_slot_busy_replay_cancel_and_drain(self):
        gate = threading.Barrier(2)
        packets = {k: self.packet(k) for k in ('First', 'Second')}

        def race(data):
            service = Supervisor(self.service.root)
            try:
                gate.wait(5)
                return service.admit(data)
            finally:
                service.db.close()

        with ThreadPoolExecutor(2) as pool:
            busy, queued = sorted(pool.map(race, packets.values()), key=lambda row: row['state'])
        self.assertEqual(queued['state'], 'queued')
        self.assertNotEqual(queued['attempt'], busy['attempt'])
        self.assertRegex(busy['attempt'], '^[0-9a-f]{32}$')
        data = packets[busy['submission']]
        self.assertEqual(busy, dict(submission=busy['submission'], digest=decode(data)['receipt']['digest'],
                                    placement='host-mi', attempt=busy['attempt'], state='busy',
                                    deadline=0, outcome=None, releases=1))
        self.assertEqual([r[0] for r in self.service.db.execute('SELECT attempt FROM payloads')],
                         [queued['attempt']])
        self.assertFalse(self.service.ledger.claim(busy['submission'], busy['attempt']))
        self.assertEqual(self.control(queued, 'cancel')['state'], 'cancelled')
        self.assertEqual(self.service.admit(data), busy)  # capacity now free
        with self.assertRaisesRegex(ValueError, 'conflicting'):
            self.service.admit(self.packet(busy['submission'], expires=self.expires + 1))
        self.service.ledger.retire()
        with self.assertRaisesRegex(ValueError, 'unavailable'):
            self.service.admit(self.packet('Late'))
        self.service = Supervisor(self.service.root)
        self.addCleanup(self.service.db.close)
        with patch('worker.time.time', return_value=self.expires + 1):
            self.assertEqual(self.service.tick(), [])
            self.assertEqual(self.service.admit(data), busy)
            for op in ('inspect', 'cancel', 'cancel'):
                self.assertEqual(self.control(busy, op), dict(busy, diagnostics=[]))

    def test_delayed_send_and_stopping_claim_remain_fenced(self):
        data = self.packet()
        cancelled = self.control(decode(data)['receipt'], 'cancel')
        self.assertEqual(cancelled['state'], 'cancelled')
        self.assertEqual(self.service.admit(data)['attempt'], cancelled['attempt'])
        job = self.service.admit(self.packet('Live'))
        self.assertTrue(self.service.ledger.claim('Live', job['attempt']))
        self.assertEqual(self.control(job, 'cancel')['state'], 'stopping')
        self.assertEqual(self.service.admit(self.packet('Delayed'))['state'], 'busy')
        self.service.db.execute("UPDATE payloads SET container=?,engine='original'", ('c' * 64,))
        with patch.object(self.service, 'remove') as remove:
            self.service.recover('original')
            remove.assert_called_once_with('c' * 64, 'original')
        settled = self.control(job, 'inspect')
        self.assertEqual((settled['state'], settled['releases']), ('cancelled', 1))
        self.assertIsNone(self.service.db.execute('SELECT packet FROM payloads').fetchone()[0])
        self.assertEqual(self.service.admit(self.packet('Next'))['state'], 'queued')

    def artifact(self, **changes):
        return dict(reason='compiler-artifact', package_id='path+file:///source#marginal-intelligence@0.2.0',
                    manifest_path='/source/Cargo.toml', target=self.target, features=[], fresh=False,
                    profile=dict(opt_level='0', test=False, debug_assertions=True),
                    executable=None, filenames=[self.output]) | changes

    def test_timing_preserves_cargo_output_limit(self):
        manifest = decode(decode(self.packet())['request'])['manifest']
        prefix = b'wharfie-preparing-v1\nwharfie-check-v1\n'
        finish = encode(self.artifact()) + b'\n{"reason":"build-finished","success":true}\n'
        padding = b'{"reason":"build-script-executed"}'.ljust(65535) + b'\n'
        for timed in (False, True):
            for extra, expected in ((0, 'success'), (1, 'output-limit')):
                marks = []
                proof = Evidence({}, manifest, self.fail, project=self.project,
                                 timing=marks.append if timed else None)
                cargo = padding * 63 + finish.rjust(65536 + extra)
                stream = io.BytesIO((prefix if timed else b'') + cargo)
                process = Mock()
                process.wait.return_value = 0
                with self.subTest(timed=timed, extra=extra), patch('worker.selectors.DefaultSelector'), \
                        patch('worker.os.read', side_effect=lambda fd, size: stream.read(size)):
                    self.assertEqual(consume(process, proof, lambda: False, 30), expected)
                    if timed and not extra:
                        self.assertEqual(marks, ['dependencies', 'cargo', 'cargoFinished'])
        for first in (b'wharfie-check-v1', b'wharfie-preparing-v1\nwharfie-preparing-v1'):
            proof = Evidence({}, manifest, self.fail, project=self.project, timing=Mock())
            with self.assertRaisesRegex(ValueError, 'timing boundary'):
                for line in first.splitlines():
                    proof.observe(line)

    def test_failed_observation_leaves_no_partial_file_or_replay_measurement(self):
        timing = self.service.root / 'timing'
        timing.mkdir(mode=0o700)
        packet = self.packet()

        def fail(value):
            if value.get('operation') == 'admit':
                raise OSError('unable to write observation')
            return encode(value)

        with patch('host.timing.encode', side_effect=fail):
            row = self.service.admit(packet)
        self.assertEqual(row['state'], 'queued')
        self.assertEqual(self.service.admit(packet), row)
        self.assertEqual(list(timing.iterdir()), [])

    def test_require_new_selected_dev_metadata_and_mapped_errors(self):
        manifest = decode(decode(self.packet())['request'])['manifest']
        for bad in (dict(fresh=True), dict(features=['mcp']), dict(features=['resident']),
                    dict(profile=dict(opt_level='3', test=False, debug_assertions=False)),
                    dict(profile=dict(opt_level='0', test=True, debug_assertions=True)),
                    dict(package_id='path+file:///source#other@0.2.0'),
                    dict(filenames=[self.output.replace('/debug/', '/release/')]),
                    dict(filenames=[self.output.replace('libmi-', 'libother-')]),
                    dict(filenames=[self.output.replace('/build/', '/../build/')])):
            proof = Evidence({}, manifest, print, project=self.project)
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                proof.observe(encode(self.artifact(**bad)))
        for key in ('package_id', 'manifest_path', 'profile'):
            incomplete = self.artifact()
            del incomplete[key]
            with self.subTest(missing=key), self.assertRaises(ValueError):
                Evidence({}, manifest, print, project=self.project).observe(encode(incomplete))
        for target in (dict(self.target, name='count-words'), dict(self.target, src_path='/source/src/main.rs'),
                       dict(self.target, kind=['lib'])):
            proof = Evidence({}, manifest, print, project=self.project)
            proof.observe(encode(self.artifact(target=target)))
            proof.observe(encode(dict(reason='build-finished', success=True)))
            self.assertEqual(proof.result(0), 'worker-error')
        for span in (dict(file_name='src/main.rs', is_primary=True),
                     dict(file_name=self.module, is_primary=False)):
            proof = Evidence({}, manifest, self.fail, project=self.project)
            proof.observe(encode(dict(reason='compiler-message', target=self.target,
                                      package_id=self.artifact()['package_id'], manifest_path='/source/Cargo.toml',
                                      message=dict(level='error', spans=[span]))))
            proof.observe(encode(dict(reason='build-finished', success=False)))
            self.assertEqual(proof.result(101), 'worker-error')

    def test_registered_seed_reuse_requires_the_pinned_package_not_just_a_target_name(self):
        manifest = decode(decode(self.packet())['request'])['manifest']
        event = dict(reason='compiler-artifact', fresh=True, target=dict(kind=['lib'], name='wharfie_app'))
        for change in ({}, dict(package_id='path+file:///source#wharfie-app@0.1.0'),
                       dict(package_id='git+https://github.com/wharfie/wharfie?rev=other#wharfie-app@0.1.0')):
            proof = Evidence({}, manifest, self.fail, seeded=True, project=self.project)
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, 'seed dependency'):
                proof.observe(encode(event | change))
            self.assertFalse(proof.reused_dependency)

    def test_cold_success_and_seeded_compiler_error_publish_actual_evidence(self):
        container = 'c' * 64
        popen = subprocess.Popen

        def docker(argv, **kwargs):
            if argv[1] == 'create':
                self.assertEqual(argv[argv.index('cargo'):], [
                    'cargo', 'check', '--frozen', '--package', 'marginal-intelligence', '--bin', 'mi',
                    '--profile', 'dev', '--target', TARGET, '--message-format=json', '--jobs', '2'])
                self.assertIn('--network=none', argv)
                self.assertEqual('tar -xf /dependencies.tar' in ' '.join(argv), seeded)
                mount = argv[argv.index('--mount') + 1]
                source = Path(mount.split('src=')[1].split(',')[0])
                self.assertEqual({p.relative_to(source).as_posix(): p.read_bytes()
                                  for p in source.rglob('*') if p.is_file()}, self.source)
            else:
                self.assertEqual(argv, ['docker', 'rm', '-f', container])
            return container

        def start(argv, **kwargs):
            self.assertEqual(argv, ['docker', 'start', '-a', container])
            lines = b''.join(encode(event) + b'\n' for event in events)
            cmd = f'import sys; sys.stdout.buffer.write({lines!r}); sys.exit({status})'
            return popen([sys.executable, '-B', '-c', cmd], **kwargs)

        for seeded, status in ((False, 0), (True, 101)):
            if seeded:
                self.service = self.start('seeded', dict(self.config, seed=self.seed))
                with self.assertRaisesRegex(ValueError, 'wrong dependency seed'):
                    self.service.admit(self.packet())
                packet = self.packet(seed=self.seed)
                span = dict(file_name='/source/' + self.module, is_primary=True,
                            line_start=42, column_start=9)
                error = dict(reason='compiler-message', target=self.target,
                             package_id=self.artifact()['package_id'], manifest_path='/source/Cargo.toml', message=dict(
                    level='error', message='x' * 500, code=dict(code='E0599'), spans=[span]))
                events = [dict(reason='compiler-artifact', fresh=True,
                               package_id='git+https://github.com/wharfie/wharfie?rev='
                                          'f1c396428850b2c00190f431dba2e8acb0d7d942#wharfie-app@0.1.0',
                               target=dict(kind=['lib'], name='wharfie_app'))] + [error] * 25
            else:
                packet = self.packet()
                events = [self.artifact()]
            events.append(dict(reason='build-finished', success=status == 0))
            plan = decode(decode(packet)['request'])
            row = self.service.admit(packet)
            with patch('worker.os.getuid', return_value=1001), \
                    patch.object(self.service, 'engine', return_value='original'), \
                    patch('worker.subprocess.check_output', side_effect=docker), \
                    patch('worker.subprocess.Popen', side_effect=start):
                self.service.execute(row['attempt'])
            result = self.control(row, 'inspect')
            self.assertEqual(result['outcome'], 'compile-error' if status else 'success')
            check_diagnostics(plan, result)
            receipt = check_receipt(plan, result)
            self.assertEqual(receipt, dict(
                kind='wharfie.builder.check.v2', project=self.project, target=TARGET, image=PROFILE['image'],
                source=sha(encode(plan['manifest'])), recipe=self.recipe, submission='Edit',
                attempt=row['attempt'], digest=row['digest'], exit_code=status, fresh=None if status else False,
                seed=plan.get('seed'), reused_dependency=seeded))
            self.assertEqual(self.control(row, 'cancel'), result)
            if status:
                self.assertEqual(len(result['diagnostics']), 24)
                self.assertEqual(result['diagnostics'][0], dict(
                    submission='Edit', attempt=row['attempt'], digest=row['digest'],
                    sourceDigest=receipt['source'], path=self.module, line=42, column=9,
                    code='E0599', message='x' * 480))
            self.assertFalse(list(self.service.root.glob('source-*')))
            self.assertIsNone(self.service.db.execute('SELECT packet FROM payloads').fetchone()[0])
            if status:
                self.service.ledger.retire(revoke=True)
                self.assertNotIn('check', self.control(row, 'inspect'))
            else:
                self.service.ledger.retire()
                self.service = Supervisor(self.service.root)
                self.addCleanup(self.service.db.close)
                with patch('supervisor.time.time', return_value=row['deadline'] + 86399) as clock:
                    self.assertEqual(self.control(row, 'inspect')['check'], receipt)
                    clock.return_value += 1
                    # Expiry is checked on read, before the daemon's next tick.
                    historical = self.control(row, 'cancel')
                    self.assertNotIn('check', historical)
                    self.assertEqual(historical['outcome'], 'success')
                    self.service.tick()
                    self.assertEqual(self.control(row, 'inspect'), historical)


if __name__ == '__main__':
    unittest.main()
