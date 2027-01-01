"""Offline allocation, release, crash recovery and bootstrap boundaries."""

import base64
from copy import deepcopy
import io
from pathlib import Path
import shutil
from types import SimpleNamespace
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import Mock, patch

from dispatch import decode, encode, job_path
from hetzner import cloud, evidence, lease, node, worker_export
from latency import native
from worker import marginal_project, sha


KEY = base64.b64encode(b'\0\0\0\x0bssh-ed25519\0\0\0\x20' + bytes(range(32))).decode()
PUBLIC = 'ssh-ed25519 ' + KEY
LOCATION = dict(name='hel1', available=True, deprecation=None)


class Project:
    binding = 'test-only'

    def __init__(self):
        self.objects = {}
        self.writes = []
        self.rate = '0.1100'
        self.fail = None

    def items(self, kind, query=''):
        if kind == 'server_types':
            return [dict(name='cpx42', architecture='x86', cores=8, memory=16, locations=[LOCATION])]
        return [deepcopy(self.objects[kind])] if kind in self.objects else []

    def request(self, method, path, body=None):
        if path == 'pricing':
            def price(rate):
                return [dict(location='hel1', price_hourly=dict(gross=rate))]
            return dict(pricing=dict(currency='USD', server_types=[dict(name='cpx42', prices=price(self.rate))],
                                     primary_ips=[dict(type='ipv4', prices=price('0.001'))]))
        kind = path.split('/')[0]
        if method == 'GET':
            return {kind[:-1]: deepcopy(self.objects[kind])}
        self.writes.append((method, path))
        if path.endswith('/actions/set_rules'):
            obj = self.objects['firewalls']
            assert method == 'POST' and path == f"firewalls/{obj['id']}/actions/set_rules"
            obj['rules'] = body['rules']
            if self.fail == 'set_rules':
                raise TimeoutError('lost firewall response')
            return dict(actions=[])
        if method == 'DELETE':
            assert path == f"{kind}/{self.objects[kind]['id']}"
            if kind == 'servers':
                self.objects['primary_ips']['assignee_id'] = None
                self.objects['firewalls']['applied_to'] = []
            del self.objects[kind]
            return {}
        assert method == 'POST' and kind not in self.objects
        obj = self.objects[kind] = dict(body, id=100 + len(self.objects))
        if kind == 'firewalls':
            obj['applied_to'] = []
        if kind == 'primary_ips':
            obj.update(location=LOCATION, ip='192.0.2.22', assignee_id=None)
        if kind == 'servers':
            ip = self.objects['primary_ips']
            ip['assignee_id'] = obj['id']
            self.objects['firewalls']['applied_to'] = [dict(type='server', server=dict(id=obj['id']))]
            obj.update(location=LOCATION, server_type=dict(name=body['server_type']),
                       image=dict(name='ubuntu-24.04'), volumes=[], private_net=[], status='running',
                       locked=False, public_net=dict(ipv4=dict(id=ip['id'], ip=ip['ip']),
                       firewalls=[dict(id=self.objects['firewalls']['id'], status='applied')]))
        if kind == self.fail:
            raise TimeoutError('lost response')
        return {kind[:-1]: obj}


class LeaseTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name).resolve()
        self.api = Project()
        self.plan = dict(name='mi-' + 'a' * 24, admin=PUBLIC, controller=PUBLIC, source='1.1.1.1', admitUntil=True,
                         excluded=cloud.baseline(self.api),
                         binding=self.api.binding, quote=cloud.quote(self.api, 'cpx42'), repo=str(self.dir))
        self.state = dict(phase='creating', ids={}, deadline=2**40, plan=self.plan, removed=[])
        self.saves = []
        self.cloud = cloud.Resources(self.api, self.state, lambda: self.saves.append(deepcopy(self.state)))

    def test_lost_create_response_reopens_without_second_server(self):
        self.api.fail = 'servers'
        with self.assertRaises(TimeoutError):
            self.cloud.create()
        self.assertEqual(self.saves[-1]['creating'], 'servers')
        instance = self.api.objects.pop('servers')
        with self.assertRaisesRegex(ValueError, 'outcome unknown'):
            self.cloud.create()
        self.api.objects['servers'] = instance
        self.cloud.create()
        self.assertEqual(self.api.writes.count(('POST', 'servers')), 1)
        self.assertEqual(self.cloud.address(), '192.0.2.22')
        self.assertEqual(self.api.objects['firewalls']['rules'][0]['source_ips'], ['1.1.1.1/32'])
        self.assertNotIn(self.api.binding, instance['user_data'])

    def test_price_change_foreign_project_and_drift_refused(self):
        self.api.rate = '0.113'
        with self.assertRaisesRegex(ValueError, 'price changed'):
            self.cloud.create()
        self.api.rate = '0.18'
        with self.assertRaisesRegex(ValueError, 'pilot limit'):
            self.cloud.create()
        self.api.rate = '0.1100'
        self.api.objects['servers'] = dict(id=1)
        with self.assertRaisesRegex(ValueError, 'unrecorded'):
            self.cloud.create()
        self.assertFalse(self.api.writes)
        del self.api.objects['servers']
        self.cloud.create()
        self.state['phase'] = 'deleting'
        self.api.objects['servers']['labels'] = {}
        with self.assertRaisesRegex(ValueError, 'ownership'):
            self.cloud.delete_one()
        self.assertNotIn(('DELETE', 'servers/103'), self.api.writes)
        with self.assertRaisesRegex(ValueError, 'original dedicated'):
            cloud.Resources(Mock(binding='different'), self.state, Mock())

    def test_no_early_deletion_on_activity_unsettled_or_retention(self):
        self.cloud.create()
        self.state.update(phase='ready', count=1, active=4)
        machine = Mock(directory=self.dir)
        machine.activity.return_value = dict(count=1, busy=1)
        machine.retire.side_effect = ValueError('unresolved')
        with patch.object(lease.time, 'time', return_value=5000):
            lease.progress(self.state, machine, self.cloud)
            machine.retire.assert_not_called()
            machine.activity.return_value = dict(count=2, busy=0)
            lease.progress(self.state, machine, self.cloud)
            self.assertEqual(self.state['active'], 5000)
        with patch.object(lease.time, 'time', return_value=6000):
            with self.assertRaisesRegex(ValueError, 'unresolved'):
                lease.progress(self.state, machine, self.cloud)
            machine.retire.side_effect = None
            machine.retire.return_value = dict(placement='host-' + self.plan['name'], state='revoked',
                                               outstanding=0, last_receipt_expiry=95000)
            self.assertEqual(lease.progress(self.state, machine, self.cloud)['phase'], 'retaining')
            lease.progress(self.state, machine, self.cloud, close=True)
            machine.archive.assert_not_called()
            self.assertIn('servers', self.api.objects)
        machine.archive.return_value = [dict(releases=1)]
        with patch.object(lease.time, 'time', return_value=95001):
            for _ in range(8):
                lease.progress(self.state, machine, self.cloud)
        self.assertEqual(self.state['phase'], 'closed')
        self.assertEqual(machine.retire.call_count, 3)
        self.assertEqual(self.api.objects, {})
        self.assertEqual([path for method, path in self.api.writes if method == 'DELETE'],
                         ['servers/103', 'primary_ips/102', 'firewalls/101', 'ssh_keys/100'])
        self.assertTrue((self.dir / 'jobs.json').is_file())

    def test_expired_unpaired_server_needs_no_ssh(self):
        self.cloud.create()
        self.state['deadline'] = 1
        machine = Mock()
        lease.progress(self.state, machine, self.cloud)
        self.assertNotIn('servers', self.api.objects)
        self.assertFalse(machine.mock_calls)

    def test_interrupted_import_is_not_an_unpaired_disposable_server(self):
        self.cloud.create()
        self.state.update(phase='installing', address=self.cloud.address())
        directory = self.dir / self.plan['name']
        directory.mkdir(mode=0o700)
        lease.write(self.dir / 'active.json', self.state)
        machine = Mock(directory=directory)
        machine.registration.return_value = dict(placement='host-' + self.plan['name'])
        machine.pair.side_effect = TimeoutError('lost probe after import')
        machine.retire.side_effect = ValueError('unresolved')
        with patch.object(lease, 'ROOT', self.dir), patch.object(lease, 'Host', return_value=machine):
            with self.assertRaises(TimeoutError):
                lease.execute(Mock(command='pair', api=self.api))
            saved = decode((self.dir / 'active.json').read_bytes())
            self.assertEqual(saved['phase'], 'pairing')
            self.assertEqual(saved['registration'], decode((directory / 'profile.json').read_bytes()))
            with self.assertRaisesRegex(ValueError, 'unresolved'):
                lease.execute(Mock(command='down', api=self.api))
        machine.retire.assert_called_once()
        self.assertIn('servers', self.api.objects)

    def test_drain_stops_new_work_while_reconciliation_is_pending(self):
        self.state.update(registration=dict(placement='host-' + self.plan['name']))
        host = node.Host(self.dir, self.state)
        host.checked = Mock(return_value=self.dir / 'unused')
        host.operator = Mock(return_value=dict(state='draining'))
        host.mi = Mock(side_effect=[
            dict(enabled=True, grant=dict(host=self.plan['name'], state='active'), unresolved=['lost']),
            dict(enabled=False, unresolved=['lost'])])
        with self.assertRaisesRegex(ValueError, 'controller still busy'):
            host.retire()
        self.assertEqual([c.args for c in host.mi.call_args_list], [('status',), ('disable',)])
        host.operator.assert_called_once()

        # A paired service may have no grant at all. Check the native
        # outstanding IDs too, even when the dispatcher reports none.
        host.mi = Mock(return_value=dict(grant=None, enabled=False, unresolved=[]))
        with patch.object(node.subprocess, 'check_output') as native:
            native.return_value = encode(dict(jobs=[dict(submission='Lost', attempt=None)]))
            with self.assertRaisesRegex(ValueError, r'native sends.*ssh inspect --submission Lost$'):
                host.retire()
            host.mi.return_value = dict(grant=dict(host=self.plan['name'], state='failed'),
                                        enabled=False, unresolved=[])
            with self.assertRaisesRegex(ValueError, r'ssh inspect --submission Lost$'):
                host.retire()
            self.assertEqual(native.call_args.args[0][1:], ['ssh', 'list', '--json'])
            host.operator.side_effect = subprocess.CalledProcessError(1, ['ssh', '-i', '/private/admin'])
            with self.assertRaisesRegex(ValueError, r'ssh inspect --submission Lost; worker drain unconfirmed$'):
                host.retire()
            host.operator.side_effect = None
            native.return_value = encode(dict(jobs=[]))
            self.assertEqual(host.retire(), dict(state='draining'))
        self.assertEqual(host.operator.call_count, 5)

    def test_unconfirmed_drain_does_not_print_the_operator_command(self):
        self.state.update(registration={}, address='192.0.2.22', pin=dict(key=PUBLIC))
        host = node.Host(self.dir, self.state)
        host.stop_sends = Mock()
        command = ['ssh', '-i', '/private/admin', self.state['address']]
        for failure, reason in [(subprocess.CalledProcessError(1, command), r'failed \(exit 1\)'),
                                (subprocess.TimeoutExpired(command, 45), 'timed out')]:
            with self.subTest(reason=reason), patch.object(node.subprocess, 'check_output',
                    side_effect=failure) as ssh, self.assertRaisesRegex(ValueError, f'^operator SSH {reason}$'):
                host.retire()
            self.assertEqual(ssh.call_args.kwargs['stderr'], subprocess.DEVNULL)

    def test_pre_cutoff_pairing_can_only_be_recovered_for_retirement(self):
        self.state.update(phase='installing', address='192.0.2.22')
        self.state['pin'] = node.pin(self.state, KEY)
        self.plan['project'] = marginal_project({'Cargo.toml': b'toml', 'Cargo.lock': b'lock'})
        host = node.Host(self.dir, self.state)
        host.stop_sends = Mock()
        host.operator = Mock(return_value=dict(state='draining'))
        profile = dict(schemaVersion=2, host=self.state['address'], port=22, user='builder',
                       public_key=PUBLIC, placement='host-' + self.plan['name'], slots=2, builds=False,
                       project=self.plan['project'], seed='a' * 64,
                       profile=dict(destination=self.state['pin']['fingerprint'], image='b' * 64,
                                    target='x86_64-unknown-linux-gnu', max_seconds=180, max_bytes=1048576,
                                    micros_per_second=node.registered_rate(self.plan['quote'])))
        lease.write(self.dir / 'profile.json', profile)
        lease.expiration(self.state, host, 100, close=True)
        self.assertEqual(self.state['phase'], 'draining')
        with self.assertRaisesRegex(ValueError, 'journaled'):
            host.retire()
        del self.plan['admitUntil']
        lease.write(self.dir / 'profile.json', dict(profile, placement='host-other'))
        with self.assertRaisesRegex(ValueError, 'registration'):
            host.retire()
        host.operator.assert_not_called()
        lease.write(self.dir / 'profile.json', profile)
        self.assertEqual(host.retire(), dict(state='draining'))
        self.assertEqual(self.state['registration'], profile)
        host.stop_sends.assert_called_once()

    def test_interrupted_archive_rechecks_settlement_and_preserves_job_history(self):
        self.cloud.create()
        self.state.update(phase='draining', count=1, registration={})
        host = node.Host(self.dir, self.state)
        host.retire = Mock(return_value=dict(placement='host-' + self.plan['name'], state='draining',
                                             outstanding=0, last_receipt_expiry=None))
        host.operator = Mock(side_effect=[TimeoutError('lost archive'), []])
        for error in (TimeoutError, ValueError):
            with self.assertRaises(error):
                lease.progress(self.state, host, self.cloud)
            self.assertEqual(self.saves[-1]['phase'], 'draining')
            self.assertIn('servers', self.api.objects)
        self.assertEqual(host.retire.call_count, 2)

    def test_archive_must_include_the_original_native_winner_even_before_first_poll(self):
        self.state.update(registration=dict(placement='host-' + self.plan['name']))
        host = node.Host(self.dir, self.state)
        root = host.paired / '.wharfie-builder' / 'ssh-v1'
        root.mkdir(mode=0o700, parents=True)
        job = root / 'job-_edit'
        job.mkdir(mode=0o700)
        settled = dict(submission='Edit', attempt='a' * 32, digest='b' * 64,
                       state='complete', outcome='success', deadline=1000)
        lease.write(job / 'record', dict(submission='Edit', digest=settled['digest'],
                                         registration=dict(config=self.state['registration'],
                                                           identity=str(self.dir / 'controller'))))
        lease.write(job / 'settled', settled)
        row = dict(settled, releases=1, placement=self.state['registration']['placement'])
        host.operator = Mock(side_effect=[[], [dict(row, attempt='c' * 32)],
                                          [row, dict(row, submission='missing')], [row], [row], [row]])
        for _ in range(3):
            with self.assertRaisesRegex(ValueError, 'native settlement'):
                host.archive()
        (job / 'blobs').mkdir()
        with self.assertRaisesRegex(ValueError, r'retained native.*ssh inspect --submission Edit$'):
            host.archive()
        (job / 'blobs').rmdir()
        (root / 'stage-orphan').mkdir()
        with self.assertRaisesRegex(ValueError, 'unfinished native'):
            host.archive()
        (root / 'stage-orphan').rmdir()
        self.assertEqual(host.archive(), [row])

    def test_existing_resources_never_become_deletion_targets(self):
        self.api.objects['servers'] = dict(id=99, labels={}, name='original')
        self.plan['excluded'] = cloud.baseline(self.api)
        self.cloud = cloud.Resources(self.api, self.state, Mock())
        self.assertEqual(self.cloud.inventory(), {})
        self.state['ids']['servers'] = 99
        with self.assertRaisesRegex(ValueError, 'pre-existing'):
            cloud.Resources(self.api, self.state, Mock())
        self.assertEqual(self.api.writes, [])

    def test_lost_create_requires_the_original_network_before_adoption_or_deletion(self):
        self.api.fail = 'servers'
        with self.assertRaises(TimeoutError):
            self.cloud.create()
        vm = self.api.objects['servers']
        original = deepcopy(vm['public_net'])
        self.state['phase'] = 'deleting'
        for change in (dict(firewalls=[]), dict(firewalls=[dict(id=9, status='applied')]),
                       dict(ipv6=dict(id=17)), dict(ipv4=dict(id=102, ip='192.0.2.23'))):
            vm['public_net'] = original | change
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.cloud.delete_one()
            self.assertNotIn('servers', self.state['ids'])
            self.assertEqual(self.state['creating'], 'servers')
        vm['public_net'] = original
        self.cloud.inventory()
        self.assertEqual(self.state['ids']['servers'], vm['id'])
        # Drift between list and the final by-ID read also bars deletion.
        changed = deepcopy(vm)
        changed['public_net']['firewalls'] = []
        with patch.object(self.api, 'request', return_value=dict(server=changed)) as request:
            with self.assertRaisesRegex(ValueError, 'configuration'):
                self.cloud.delete_one()
            request.assert_called_once_with('GET', 'servers/103')
        del self.api.objects['firewalls']
        with self.assertRaisesRegex(ValueError, 'resource loss'):
            self.cloud.delete_one()
        self.assertNotIn(('DELETE', 'servers/103'), self.api.writes)

    def test_lost_server_delete_resumes_from_saved_intent(self):
        self.cloud.create()
        self.state['phase'] = 'deleting'
        send = self.api.request

        def lose_delete(method, path):
            reply = send(method, path)
            if method == 'DELETE':
                raise TimeoutError('lost delete response')
            return reply

        with patch.object(self.api, 'request', side_effect=lose_delete), self.assertRaises(TimeoutError):
            self.cloud.delete_one()
        reopened = cloud.Resources(self.api, self.saves[-1], Mock())
        self.assertEqual(reopened.state['deleting'], 'servers')
        for _ in range(4):
            reopened.delete_one()
        self.assertEqual(reopened.state['phase'], 'closed')
        self.assertEqual(self.api.writes.count(('DELETE', 'servers/103')), 1)

    def test_roaming_replaces_only_private_firewall_and_reconciles_without_resend(self):
        self.cloud.create()
        firewall = self.api.objects['firewalls']
        old_plan = deepcopy(self.plan)
        with self.assertRaises(ValueError):
            self.cloud.move_source('0.0.0.0')
        firewall['applied_to'].append(dict(type='server', server=dict(id=7)))
        with self.assertRaisesRegex(ValueError, 'this server alone'):
            self.cloud.move_source('8.8.8.8')
        firewall['applied_to'].pop()
        self.api.fail = 'set_rules'
        with self.assertRaises(TimeoutError):
            self.cloud.move_source('8.8.8.8')
        self.assertEqual(self.saves[-1]['moving'], '8.8.8.8')
        self.assertEqual(firewall['rules'], [dict(direction='in', protocol='tcp', port='22',
                                                  source_ips=['8.8.8.8/32'])])
        with self.assertRaisesRegex(ValueError, 'pending'):
            self.cloud.move_source('9.9.9.9')
        reopened = cloud.Resources(self.api, self.state, Mock())
        lease.progress(self.state, Mock(), reopened)
        self.assertNotIn('moving', self.state)
        self.assertEqual(self.state['plan'], old_plan)
        self.assertEqual(cloud.Resources(self.api, self.state, Mock()).address(), '192.0.2.22')
        self.assertEqual(self.api.writes.count(('POST', 'firewalls/101/actions/set_rules')), 1)

    def test_pending_firewall_change_blocks_deletion_but_not_early_drain(self):
        self.cloud.create()
        self.state.update(phase='ready', moving='8.8.8.8')
        host = Mock(directory=self.dir)
        host.retire.return_value = dict(placement='host-' + self.plan['name'], state='draining',
                                        outstanding=0, last_receipt_expiry=None)
        host.archive.return_value = []
        before = self.api.writes.copy()
        with self.assertRaisesRegex(ValueError, 'access rule'):
            lease.progress(self.state, host, self.cloud, close=True)
        self.assertEqual(self.saves[-1]['phase'], 'draining')
        self.assertEqual(self.api.writes, before)
        host.retire.assert_called_once()
        host.archive.assert_not_called()
        self.api.objects['firewalls']['rules'][0]['source_ips'] = ['8.8.8.8/32']
        lease.progress(self.state, host, self.cloud)
        self.assertEqual(self.api.writes[len(before):], [('DELETE', 'servers/103')])

    def test_a_timeout_or_admitted_cancellation_cannot_authorize_a_new_send(self):
        host = node.Host(self.dir, self.state)
        host.checked = Mock(return_value=self.dir / 'unused')
        host.activity = Mock(return_value=dict(count=1, busy=0))
        host.mi = Mock(return_value=dict(enabled=False, unresolved=[],
                                         grant=dict(state='failed', host=self.plan['name'])))
        record = dict(submission='first', digest='a' * 64, plan_digest='b' * 64)
        host.native_records = Mock(return_value={'first': record})
        fence = dict(submission='first', placement='host-' + self.plan['name'], action='inspect',
                     event='result', exitCode=0, diagnostics=[], digest=record['digest'],
                     planDigest=record['plan_digest'],
                     state='cancelled', deadline=0, releases=1, outcome=None, certified=False)
        with patch.object(node.subprocess, 'check_output') as inspect:
            inspect.side_effect = subprocess.CalledProcessError(3, 'inspect')
            with self.assertRaises(subprocess.CalledProcessError):
                host.confirm_fence('first')
            inspect.side_effect = None
            for change in (dict(submission='another'), dict(placement='wrong'), dict(deadline=500),
                           dict(state='busy'), dict(state='unknown'), dict(releases=0),
                           dict(digest='c' * 64), dict(diagnostics=[{}])):
                inspect.return_value = encode({**fence, **change})
                with self.subTest(change=change), self.assertRaisesRegex(ValueError, 'fence'):
                    host.confirm_fence('first')
            inspect.return_value = encode(fence)
            self.assertEqual(host.confirm_fence('first'), fence)
            host.native_records.return_value['other'] = dict(submission='other')
            with self.assertRaisesRegex(ValueError, 'only native baseline'):
                host.confirm_fence('first')
            host.mi.return_value['unresolved'] = [dict(submission='first')]
            with self.assertRaisesRegex(ValueError, 'settled'):
                host.confirm_fence('first')
            self.assertTrue(all(args[0][1:3] == ['ssh', 'inspect'] for args, _ in inspect.call_args_list))

    def test_recovered_proof_cannot_switch_grants_after_interruption(self):
        self.cloud.create()
        self.state.update(phase='ready', proof='requested', grant='original')
        (self.dir / self.plan['name']).mkdir(mode=0o700)
        lease.write(self.dir / 'active.json', self.state)
        with patch.object(lease, 'ROOT', self.dir), patch.object(lease, 'Host') as host:
            with self.assertRaisesRegex(ValueError, 'unchanged approval'):
                lease.execute(Mock(command='prove', api=self.api, after_fence='first', grant='other'))
            host.return_value.prove.assert_not_called()

    def test_no_combined_upload_on_expiry_or_changed_selection(self):
        self.plan.update(revision='tip')
        host = node.Host(self.dir, self.state)
        baseline = dict(enabled=True, state='passed', settled=True, stale=False, revision='tip')
        host.native_records = Mock(return_value={})
        host.winning_check = Mock(return_value=dict(submission='first'))
        host.mi = Mock()
        for digest, tip, now in [('changed', 'tip', 123), ('approved', 'other', 123),
                                 ('approved', 'tip', self.state['deadline'])]:
            host.grant = Mock(side_effect=[baseline, dict(digest=digest, baseline=tip)])
            with patch.object(node.time, 'time', side_effect=[123, now]), self.assertRaisesRegex(ValueError, 'combined'):
                host.prove('approved')
        host.grant = Mock(return_value=dict(baseline, revision='wrong'))
        with self.assertRaisesRegex(ValueError, 'baseline refused'):
            host.prove('approved')
        host.mi.assert_not_called()

    def test_proof_needs_distinct_live_receipts_for_the_same_source(self):
        self.plan.update(revision='tip', project=dict(bin='mi'))
        host = node.Host(self.dir, self.state)
        passed = dict(enabled=True, state='passed', settled=True, stale=False, revision='tip')
        host.mi = Mock(return_value=dict(passed, attempt='second'))
        records = {k: dict(submission=k) for k in ('first', 'second')}

        def receipt(key, source='snapshot', certified=True, attempt=None):
            return dict(state='complete', outcome='success', certified=certified,
                        check=dict(kind='wharfie.builder.check.v2', project=self.plan['project'],
                                   submission=key, attempt=attempt or key, source=source))

        for jobs, last, error in [({'first': records['first']}, None, 'one new'),
                                  (records, receipt('second', certified=False), 'live pilot'),
                                  (records, receipt('second', attempt='other'), 'live pilot'),
                                  (records, receipt('second', source='other'), 'same snapshot'),
                                  (records, receipt('second'), None)]:
            host.grant = Mock(side_effect=[dict(passed, attempt='first'), dict(digest='approved', baseline='tip')])
            host.native_records = Mock(side_effect=[{}, {'first': records['first']}, jobs])
            host.inspect = Mock(side_effect=[receipt('first'), last])
            if error:
                with self.subTest(error=error), self.assertRaisesRegex(ValueError, error):
                    host.prove('approved')
            else:
                proof = host.prove('approved')
                self.assertEqual([r['submission'] for r in proof['checks']], ['first', 'second'])

    def test_reopen_after_deadline_drains_even_if_activity_is_unreachable(self):
        self.cloud.create()
        self.state.update(phase='ready', deadline=10)
        host = Mock()
        host.retire.side_effect = TimeoutError('lost drain reply')
        with self.assertRaises(TimeoutError):
            lease.progress(self.state, host, self.cloud)
        host.activity.assert_not_called()
        self.assertEqual(self.saves[-1]['phase'], 'draining')
        self.assertIn('servers', self.api.objects)

    def test_paired_trial_requires_the_exact_standalone_fixture(self):
        repo = self.dir / 'author'
        shutil.copytree(node.HERE.parent / 'fixtures/marginal', repo)

        def git(*args):
            return subprocess.check_output(['/usr/bin/git', '-c', 'core.hooksPath=/dev/null',
                                            '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org',
                                            *args], cwd=repo, env=node.ENV, text=True).strip()

        git('init', '-q')
        git('commit', '-qm', 'Empty root', '--allow-empty')
        git('add', '.')
        git('commit', '-qm', 'Fixture')
        tip = git('rev-parse', 'HEAD')
        node.check_fixture(repo, tip)
        (repo / 'unexpected').touch()
        with self.assertRaisesRegex(ValueError, 'standalone synthetic'):
            node.check_fixture(repo, tip)

    def test_comparison_is_an_explicit_allocation_choice(self):
        repo = self.dir / 'repo'
        repo.mkdir()
        (repo / 'Cargo.toml').write_bytes(b'toml')
        (repo / 'Cargo.lock').write_bytes(b'lock')
        lease.write(self.dir / 'builder-candidate.json', dict(source='commit', hostChecksumsSha256='1' * 64))
        for name in ('mi', 'builder'):
            (self.dir / name).write_bytes(b'fake')
            (self.dir / name).chmod(0o700)
        args = SimpleNamespace(api=self.api, command='plan', marginal=repo, candidate=self.dir,
                               mi=self.dir / 'mi', builder=self.dir / 'builder', paired=False, seeded_repo=None,
                               sums='a' * 64, source='1.1.1.1', size='cpx42')
        keys = ['ssh-ed25519 ' + char * 68 for char in 'abcde']
        with patch.object(lease, 'ROOT', self.dir), patch.object(lease, 'inputs'), \
                patch.object(lease, 'key', side_effect=keys), \
                patch.object(lease.subprocess, 'check_output', return_value='tip\n'):
            single = lease.execute(args)
            self.assertNotIn('paired', single['plan'])
            self.assertEqual(single['plan']['controller'], keys[1])
            args.paired = True
            with self.assertRaisesRegex(ValueError, 'seeded-repo'):
                lease.execute(args)
            args.seeded_repo = self.dir / 'second'
            args.seeded_repo.mkdir()
            paired = lease.execute(args)
            plan = paired['plan']
            self.assertTrue(plan['paired'] and plan['timing'])
            self.assertNotIn('controller', plan)
            self.assertEqual(plan['controllers'], dict(cold=keys[3], seeded=keys[4]))
            self.assertEqual(plan['placements'], ['host-cold', 'host-seeded'])
            self.assertEqual((plan['slots'], plan['lifetime'], plan['idle'], plan['receiptRetention']),
                             (2, 7200, 900, 86400))
            self.assertEqual(plan['quote']['hourly'], '0.1110')
            self.assertEqual(paired['digest'], sha(encode(plan)))
            for approval in (single['digest'], sha(encode(dict(plan, paired=False)))):
                with self.assertRaisesRegex(ValueError, 'approval'):
                    lease.execute(SimpleNamespace(api=self.api, command='up', approve=approval))
            self.assertEqual(self.api.writes, [])
            result = lease.execute(SimpleNamespace(api=self.api, command='up', approve=paired['digest']))
            self.assertEqual(result['modes'], {mode: dict(stage='new') for mode in node.MODES})
            self.assertEqual(self.api.writes.count(('POST', 'servers')), 1)

    def test_only_approved_pair_and_public_material_cross_admin_ssh(self):
        pair = {'Cargo.toml': b'toml', 'Cargo.lock': b'lock'}
        client = 'wharfie-builder-aarch64-apple-darwin'
        linux = 'wharfie-builder-x86_64-unknown-linux-gnu'
        registered = dict(protocol=2, recipe='marginal-intelligence/mi-check-v2', admitUntil=True)
        manifest = dict(kind='wharfie.builder.candidate', registered=registered, source='commit',
                        files={client: dict(sha256=sha(b'binary')), linux: dict(sha256=sha(b'other'))},
                        hostChecksumsSha256='1' * 64)
        assets = {'builder-candidate.json': encode(manifest), 'wharfie-builder-host.tar.gz': b'kit',
                  client: b'binary', linux: b'other'}
        sums = ''.join(f'{sha(data)}  {name}\n' for name, data in assets.items()).encode()
        for name, data in {**pair, **assets, 'SHA256SUMS': sums, 'controller': b'private',
                           'main.rs': b'not approved'}.items():
            (self.dir / name).write_bytes(data)
        installer = node.HERE / 'install.sh'
        subprocess.run(['/bin/bash', '-n', installer], check=True)
        self.plan.update(candidate=str(self.dir), project=marginal_project(pair), commit='commit',
                         sums=sha(sums), builder_digest=sha(b'binary'), install=sha(installer.read_bytes()))
        with self.assertRaisesRegex(ValueError, 'native client'):
            node.inputs(dict(self.plan, builder_digest=sha(b'changed')))
        self.state.update(address='192.0.2.1', deadline=1912345678)
        self.state.update(pin=node.pin(self.state, KEY))
        with tarfile.open(fileobj=io.BytesIO(node.payload(self.state))) as tar:
            self.assertEqual(set(tar.getnames()), {'kit.tar.gz', 'kit.digest', 'install.sh', 'Cargo.toml',
                             'Cargo.lock', 'inputs.sha256', 'address', 'controller.pub', 'name', 'fingerprint',
                             'deadline', 'rate'})
            self.assertEqual(tar.extractfile('deadline').read(), b'1912345678')
            self.assertEqual(tar.extractfile('controller.pub').read(), PUBLIC.encode())
        with self.subTest('old kit with correct checksums but no lease support'):
            del registered['admitUntil']
            old = encode(manifest)
            old_sums = sums.replace(sha(assets['builder-candidate.json']).encode(), sha(old).encode())
            (self.dir / 'builder-candidate.json').write_bytes(old)
            (self.dir / 'SHA256SUMS').write_bytes(old_sums)
            with self.assertRaisesRegex(ValueError, 'lease support'):
                node.inputs(dict(self.plan, sums=sha(old_sums)))
            (self.dir / 'builder-candidate.json').write_bytes(assets['builder-candidate.json'])
            (self.dir / 'SHA256SUMS').write_bytes(sums)
        with self.subTest('paired bootstrap'), patch.object(node, 'check_fixture'):
            paired = dict(self.plan, paired=True, kitDigest='1' * 64, seededRepo=str(self.dir), revision='tip',
                          helpers={k: sha((node.HERE / k).read_bytes()) for k in node.HELPERS},
                          controllers=dict(cold='ssh-ed25519 ' + 'a' * 68, seeded='ssh-ed25519 ' + 'b' * 68))
            del paired['controller']
            with self.assertRaisesRegex(ValueError, 'host kit'):
                node.inputs(paired)
            buffer = io.BytesIO()
            with tarfile.open(fileobj=buffer, mode='w:gz') as archive:
                archive.addfile(tarfile.TarInfo('wharfie-builder-host/experiments/builders/host/timing.py'))
            kit = buffer.getvalue()
            (self.dir / 'wharfie-builder-host.tar.gz').write_bytes(kit)
            revised = sums.replace(sha(b'kit').encode(), sha(kit).encode())
            (self.dir / 'SHA256SUMS').write_bytes(revised)
            paired['sums'] = sha(revised)
            with self.assertRaisesRegex(ValueError, 'paired installer'):
                node.inputs(dict(paired, helpers={}))
            with self.assertRaisesRegex(ValueError, 'separate restricted keys'):
                node.payload(dict(self.state, plan=dict(paired, controllers=dict.fromkeys(node.MODES, PUBLIC))))
            with tarfile.open(fileobj=io.BytesIO(node.payload(dict(self.state, plan=paired)))) as tar:
                self.assertEqual(set(tar.getnames()), {'kit.tar.gz', 'kit.digest', 'install.sh', 'Cargo.toml',
                                 'Cargo.lock', 'inputs.sha256', 'address', 'cold.pub', 'seeded.pub', 'name',
                                 'fingerprint', 'deadline', 'rate', 'paired.sh', 'worker_export.py', 'ingress.py'})
                for mode in node.MODES:
                    self.assertEqual(tar.extractfile(mode + '.pub').read(), paired['controllers'][mode].encode())
            (self.dir / 'wharfie-builder-host.tar.gz').write_bytes(assets['wharfie-builder-host.tar.gz'])
            (self.dir / 'SHA256SUMS').write_bytes(sums)
        (self.dir / 'Cargo.lock').write_bytes(b'different')
        with self.assertRaisesRegex(ValueError, 'unapproved Cargo'):
            node.payload(self.state)
        with self.assertRaises(ValueError):
            node.pin(self.state, 'not-a-console-key')


class ComparisonTests(unittest.TestCase):
    """No networking, actual operator journal, fake cloud and pinned peer."""
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.api = Project()
        self.project = marginal_project({'Cargo.toml': b'toml', 'Cargo.lock': b'lock'})
        cold = dict(image='a' * 64, project=self.project)
        self.qualified = dict(cold=cold, seeded=dict(cold, seed='c' * 64))
        self.name = 'mi-' + 'b' * 24
        self.directory = evidence.directory(self.root / self.name)
        self.plan = dict(name=self.name, repo=str(self.root), revision='tip', project=self.project,
                         seededRepo=str(self.root / 'second'), kitDigest='1' * 64,
                         controllers=dict(cold=PUBLIC, seeded='ssh-ed25519 ' + 'a' * 68),
                         admin=PUBLIC, source='1.1.1.1', admitUntil=True, paired=True, timing=True,
                         binding=self.api.binding, excluded=cloud.baseline(self.api),
                         quote=cloud.quote(self.api, 'cpx42'), builder_digest='e' * 64)
        self.state = dict(phase='creating', plan=self.plan, ids={}, removed=[], deadline=2**40,
                          modes={mode: dict(stage='new') for mode in node.MODES})
        self.cloud = cloud.Resources(self.api, self.state, self.save)
        self.cloud.create()
        self.state.update(phase='installing', address=self.cloud.address())
        self.state['pin'] = node.pin(self.state, KEY)
        self.profiles = {}
        for mode in node.MODES:
            evidence.directory(self.directory / mode)
            evidence.directory(self.directory / mode / 'tmp')
            profile = dict(schemaVersion=2, placement='host-' + mode,
                           host=self.state['address'], port=22, user='builder', public_key=PUBLIC,
                           slots=2, builds=False, project=self.project,
                           profile=dict(image=cold['image'], target='x86_64-unknown-linux-gnu',
                                        destination=self.state['pin']['fingerprint'], max_seconds=180,
                                        max_bytes=1048576, micros_per_second=node.registered_rate(self.plan['quote'])))
            if mode == 'seeded':
                profile.update(seed=self.qualified[mode]['seed'])
            self.profiles[mode] = profile
        self.save()
        self.calls = []
        self.loss = None
        self.disabled = set()
        self.pending = {mode: [] for mode in node.MODES}
        self.until = dict(cold=None, seeded=None)
        self.rows = {mode: [] for mode in node.MODES}
        self.traces = {mode: {} for mode in node.MODES}
        self.ingress = {mode: [] for mode in node.MODES}
        self.clock = 1000
        for obj, attr, value in [
                (lease, 'ROOT', self.root), (lease.time, 'time', lambda: self.clock),
                (node, 'check_fixture', Mock()),
                (node.Host, 'ssh', lambda h, *a, **kw: self.ssh(h, *a, **kw)),
                (node.Host, 'operator', lambda h, script: self.operator(h, script)),
                (node.Host, 'checked', lambda h, name: self.root / name),
                (node.Host, 'client', lambda h, action, *args: self.client(h, action, *args)),
                (node.Host, 'mi', lambda h, action, *args: self.mi(h, action, *args)),
                (node.subprocess, 'check_output', self.list_jobs)]:
            handle = patch.object(obj, attr, value)
            handle.start()
            self.addCleanup(handle.stop)

    def save(self):
        lease.write(self.root / 'active.json', self.state)

    def command(self, command, mode=None, **options):
        try:
            return lease.execute(SimpleNamespace(api=self.api, command=command, mode=mode, **options))
        finally:
            self.state = decode((self.root / 'active.json').read_bytes())

    def host(self, mode):
        return node.Host(self.directory, self.state, mode)

    def observe(self, host, action):
        self.calls.append((host.mode, action))
        if self.loss == (host.mode, action):
            raise TimeoutError('lost reply')

    def ssh(self, host, command, **kwargs):
        if command.startswith('head '):
            return encode(self.qualified)
        action, mode = command.split()[-2:]
        self.assertEqual(mode, host.mode)
        self.observe(host, action)
        if action in ('seal', 'prepare'):
            return encode(self.profiles[mode])
        return b''

    def operator(self, host, script):
        self.assertIn('/srv/wharfie/forge-' + host.mode, script)
        if 'service.ledger.retire' in script:
            self.observe(host, 'drain')
            revoked = 'retire(True)' in script
            return dict(placement=host.state['registration']['placement'], outstanding=0,
                        state='revoked' if revoked else 'draining', last_receipt_expiry=self.until[host.mode])
        if 'collect(service)' in script:
            self.observe(host, 'export')
            return dict(jobs=self.rows[host.mode], worker=self.traces[host.mode], ingress=self.ingress[host.mode])
        if 'print(encode(ledger_digest(root))' in script:
            return sha(host.mode.encode())
        if 'ORDER BY submission LIMIT' in script:
            self.observe(host, 'archive')
            return self.rows[host.mode]
        if 'count(*)' in script:
            return dict(count=len(self.rows[host.mode]), busy=0)
        self.assertIn(str(self.state['deadline']), script)
        return True

    def client(self, host, action, name, *args):
        self.assertEqual(name, host.mode)
        self.observe(host, action)
        registration = encode(dict(config=self.profiles[host.mode], identity=str(host.directory / 'controller')))
        if action == 'import':
            state = evidence.directory(evidence.directory(host.paired / '.wharfie-builder') / 'ssh-v1')
            self.assertEqual(args[-1], host.directory / 'controller')
            path = state / f'host-{name}.json'
            if path.exists():
                self.assertEqual(path.read_bytes(), registration)
            else:
                path.write_bytes(registration)
                path.chmod(0o600)
            return {}
        if action == 'describe':
            return dict(host=self.profiles[host.mode], registrationDigest=sha(registration))
        self.assertEqual(action, 'probe')
        return dict(capabilities=dict(state='accepting'), sourceTransferred=False)

    def mi(self, host, action, *args):
        self.observe(host, action)
        if action == 'preview':
            self.assertEqual(args, (self.root / 'builder', host.paired, host.plan['name']))
            return dict(digest=host.mode, baseline='tip')
        self.assertIn(action, ('status', 'disable'))
        if action == 'disable':
            self.disabled.add(host.mode)
        active = host.mode not in self.disabled and host.state.get('proof') == 'passed'
        return dict(grant=dict(state='active' if active else 'disabled', host=host.plan['name'], protocol=2,
                               recipe=native.MARGINAL, approvalDigest=host.mode,
                               registrationDigest=host.state.get('registrationDigest')),
                    dispatcher=dict(current=True, version='0', revision='a' * 40, installation=sha(host.mode.encode()),
                                    builderProtocols=[1, 2]),
                    capacity=dict(limit=2, held=0, queued=0, available=2),
                    enabled=active, unresolved=[])

    def list_jobs(self, argv, *, env, cwd, timeout):
        self.assertEqual(argv[1:], ['ssh', 'list', '--json'])
        self.assertEqual(str(cwd), env['HOME'])
        self.assertIn(cwd, [self.directory / mode / 'paired' for mode in node.MODES])
        evidence.directory(evidence.directory(cwd / '.wharfie-builder') / 'ssh-v1')
        return encode(dict(kind='wharfie.builder.ssh.list', schemaVersion=1, jobs=self.pending[cwd.parent.name]))

    def proof(self, mode):
        receipt = dict(submission='Setup', attempt='1' * 32, planDigest='2' * 64, requestDigest='3' * 64,
                       sourceDigest='4' * 64, expires=100000, revision='tip', snapshot='5' * 64,
                       registrationDigest=self.state['modes'][mode]['registrationDigest'], grantDigest=mode)
        baseline = dict(state='passed', enabled=True, settled=True, stale=False, recovered=False,
                        diagnostics=[], attempt=receipt['attempt'], receipt=receipt)
        return dict(checks=[], grant=mode, baseline=baseline)

    def proven(self, mode):
        self.command('pair', mode)
        # Lifecycle tests use an empty peer. Exercise the setup send separately.
        with patch.object(node.Host, 'prove', return_value=self.proof(mode)):
            self.command('prove', mode, grant=mode, after_fence=None)

    def test_exactly_one_enrollment_before_trial_and_no_combined_upload(self):
        self.command('pair', 'cold')
        host = self.host('cold')
        baseline = self.proof('cold')['baseline']
        receipt = baseline['receipt']
        check = dict(submission='Setup', attempt=receipt['attempt'], digest=receipt['requestDigest'],
                     source=receipt['sourceDigest'])
        host.grant = Mock(side_effect=[baseline, dict(digest='cold', baseline='tip')])
        host.winning_check = Mock(return_value=check)
        host.mi = Mock(side_effect=AssertionError('unexpected second send'))
        self.assertEqual(host.prove('cold')['checks'], [check])
        host.winning_check.assert_called_once_with(set(), baseline)

    def test_missing_ledger_pin_and_late_ingress_block_handoff(self):
        self.proven('cold')
        state = self.state['modes']['cold']
        pin = state.pop('ledgerDigest')
        self.save()
        with self.assertRaisesRegex(ValueError, 'ledger pin'):
            self.command('handoff', 'cold', machine='1' * 64)
        self.state['modes']['cold']['ledgerDigest'] = pin
        self.save()
        self.command('finish', 'cold')
        self.ingress['cold'].append('a' * 64)
        with self.assertRaisesRegex(ValueError, 'conflicting private evidence'):
            self.command('pair', 'seeded')
        self.assertNotIn(('seeded', 'start'), self.calls)

    def test_isolated_handoffs_and_one_way_switch_without_automatic_uploads(self):
        with self.assertRaisesRegex(ValueError, 'mode'):
            self.command('pair')
        with self.assertRaisesRegex(ValueError, 'cold'):
            self.command('pair', 'seeded')
        self.proven('cold')
        machine = '1' * 64
        cold = self.command('handoff', 'cold', machine=machine)
        with self.assertRaisesRegex(ValueError, 'cold'):
            self.command('pair', 'seeded')
        self.loss = ('cold', 'stop')
        with self.assertRaises(TimeoutError):
            self.command('finish', 'cold')
        self.assertEqual(self.state['modes']['cold']['stage'], 'closing')
        with self.assertRaisesRegex(ValueError, 'cold'):
            self.command('pair', 'seeded')
        self.loss = None
        self.command('finish', 'cold')
        self.pending['cold'] = [dict(submission='Cold-Original')]
        with self.assertRaisesRegex(ValueError, 'ssh inspect --submission Cold-Original'):
            self.command('pair', 'seeded')
        self.assertNotIn(('seeded', 'prepare'), self.calls)
        self.pending['cold'].clear()
        self.command('pair', 'seeded')
        with self.assertRaisesRegex(ValueError, 'review'):
            self.command('prove', 'seeded', grant='cold', after_fence=None)
        with patch.object(node.Host, 'grant', return_value=dict(digest='cold', baseline='tip')):
            with self.assertRaisesRegex(ValueError, 'separate grant'):
                self.command('prove', 'seeded', grant='cold', after_fence=None)
        with self.assertRaisesRegex(ValueError, 'proof'):
            self.command('handoff', 'seeded', machine=machine)
        with patch.object(node.Host, 'prove', return_value=self.proof('seeded')):
            self.command('prove', 'seeded', grant='seeded', after_fence=None)
        seeded = self.command('handoff', 'seeded', machine=machine)
        for field in ('HOME', 'pairedHome', 'MI_HOME', 'TMPDIR', 'repo', 'host', 'worker', 'state'):
            self.assertNotEqual(cold[field], seeded[field])
        for item in (cold, seeded):
            self.assertEqual(item['client'], str(self.root / 'builder'))
            self.assertEqual(item['WHARFIE_BUILDER_TIMING'], '1')
            self.assertEqual(Path(item['header']).parent, Path(item['evidence']))
            self.assertEqual(native.read(Path(item['qualification'])), self.qualified[item['mode']])
        headers = [native.read(Path(item['header'])) for item in (cold, seeded)]
        self.assertEqual(native.report(headers)['qualification'], 'pending')
        self.assertEqual([h['qualification'] for h in headers], list(self.qualified.values()))
        self.assertNotEqual(headers[0]['registrationDigest'], headers[1]['registrationDigest'])
        self.assertEqual(headers[0]['worker'], headers[1]['worker'])
        services = [native.read(Path(h['evidence']) / 'service.json') for h in (cold, seeded)]
        self.assertEqual(services[1]['afterLedgerDigest'], services[0]['ledgerDigest'])
        self.assertEqual(services[1]['after'], 'host-cold')
        self.assertNotEqual(services[0]['controllerKeyDigest'], services[1]['controllerKeyDigest'])
        for key in ('list', 'retired', 'jobs', 'drained', 'ingress', 'enable'):
            self.assertTrue((Path(cold['evidence']) / (key + '.json')).is_file())
        self.assertLess(self.calls.index(('cold', 'export')), self.calls.index(('seeded', 'prepare')))
        self.assertFalse({'check', 'enable'} & {action for _, action in self.calls})
        with self.assertRaisesRegex(ValueError, 'used'):
            self.command('pair', 'cold')
        with self.assertRaisesRegex(ValueError, 'controller'):
            self.command('handoff', 'seeded', machine='2' * 64)

    def test_interrupted_handoff_pins_controller_before_publishing_header(self):
        self.proven('cold')
        preserve = evidence.preserve

        def interrupted(path, value):
            preserve(path, value)
            if path.name == 'header.json':
                raise OSError('lost handoff')

        machine = '1' * 64
        with patch.object(evidence, 'preserve', side_effect=interrupted):
            with self.assertRaisesRegex(OSError, 'lost handoff'):
                self.command('handoff', 'cold', machine=machine)
        self.assertEqual(self.state['machine'], machine)
        self.command('handoff', 'cold', machine=machine)
        self.command('finish', 'cold')
        self.proven('seeded')
        with self.assertRaisesRegex(ValueError, 'changed controller'):
            self.command('handoff', 'seeded', machine='2' * 64)
        self.assertFalse((self.directory / 'seeded/evidence/header.json').exists())

    def test_idle_between_modes_cannot_be_reset_by_switch(self):
        self.proven('cold')
        self.command('finish', 'cold')
        self.clock += cloud.IDLE
        with self.assertRaisesRegex(ValueError, 'idle'):
            self.command('pair', 'seeded')
        self.assertNotIn(('seeded', 'prepare'), self.calls)
        self.command('watch')
        self.assertTrue((self.directory / 'cold/jobs.json').exists())
        self.assertNotIn('servers', self.api.objects)

    def test_deadline_closes_both_even_after_lost_start(self):
        self.proven('cold')
        self.command('finish', 'cold')
        self.loss = ('seeded', 'start')
        with self.assertRaises(TimeoutError):
            self.command('pair', 'seeded')
        self.assertEqual(self.state['modes']['seeded']['stage'], 'pairing')
        self.assertEqual(self.state['modes']['seeded']['registrationDigest'],
                         self.host('seeded').registration_digest())
        self.assertLess(self.calls.index(('seeded', 'describe')), self.calls.index(('seeded', 'start')))
        self.clock = self.state['deadline']
        self.calls.clear()
        self.pending['cold'] = [dict(submission='Unresolved')]
        with patch.object(node.Host, 'activity', side_effect=AssertionError('expired')):
            with self.assertRaisesRegex(ValueError, 'cold: .*ssh inspect --submission Unresolved'):
                self.command('watch')
        self.assertTrue(all((mode, 'drain') in self.calls for mode in node.MODES))
        self.assertIn('servers', self.api.objects)
        self.assertEqual(self.state['phase'], 'draining')
        self.pending['cold'].clear()
        self.command('down')
        self.assertNotIn('servers', self.api.objects)

    def test_absence_requires_unpublished_prepare_and_confirmed_seal(self):
        self.loss = ('cold', 'prepare')
        with self.assertRaises(TimeoutError):
            self.command('pair', 'cold')
        self.loss = ('cold', 'seal')
        with self.assertRaisesRegex(ValueError, 'cold'):
            self.command('down')
        self.assertIn('servers', self.api.objects)
        self.loss = None
        self.profiles['cold'] = None
        self.command('down')
        self.assertEqual(self.state['modes']['cold']['stage'], 'absent')
        self.assertNotIn('servers', self.api.objects)

    def test_missing_published_side_never_means_uninstalled(self):
        self.proven('cold')
        self.command('finish', 'cold')
        self.proven('seeded')
        self.profiles['cold'] = None
        with self.assertRaisesRegex(ValueError, 'cold: missing original service'):
            self.command('down')
        self.assertIn('servers', self.api.objects)
        self.assertIn('seeded', self.disabled)
        self.assertEqual(self.state['modes']['seeded']['stage'], 'stopped')

    def test_missing_controller_directory_still_drains_both_remote_ledgers(self):
        self.proven('cold')
        self.command('finish', 'cold')
        self.proven('seeded')
        self.calls.clear()
        original = self.directory / 'seeded'
        moved = original.rename(self.directory / 'missing')
        with self.assertRaisesRegex(ValueError, 'seeded: operation unconfirmed'):
            self.command('revoke')
        self.assertTrue(all((mode, 'drain') in self.calls for mode in node.MODES))
        self.assertIn('servers', self.api.objects)
        self.assertFalse(original.exists())
        moved.rename(original)
        self.command('down')
        self.assertNotIn('servers', self.api.objects)

    def test_lost_proof_never_sends_again_or_allows_handoff(self):
        self.command('pair', 'cold')
        with patch.object(node.Host, 'prove', side_effect=TimeoutError('lost proof')) as send:
            with self.assertRaises(TimeoutError):
                self.command('prove', 'cold', grant='cold', after_fence=None)
            with self.assertRaisesRegex(ValueError, 'already requested'):
                self.command('prove', 'cold', grant='cold', after_fence=None)
            with self.assertRaisesRegex(ValueError, 'fenced enrollment'):
                self.command('prove', 'cold', grant='other', after_fence='Original')
            with self.assertRaisesRegex(ValueError, 'proof'):
                self.command('handoff', 'cold', machine='1' * 64)
            send.assert_called_once_with('cold')

    def test_partial_registration_lost_replies_and_pinned_recovery(self):
        self.loss = ('cold', 'prepare')
        with self.assertRaises(TimeoutError):
            self.command('pair', 'cold')
        self.assertEqual(self.state['modes']['cold']['stage'], 'preparing')
        self.loss = ('cold', 'probe')
        with self.assertRaises(TimeoutError):
            self.command('pair', 'cold')
        self.assertEqual(self.state['modes']['cold']['registration'], self.profiles['cold'])
        self.profiles['cold']['seed'] = 'a' * 64
        with self.assertRaisesRegex(ValueError, 'registration'):
            self.command('pair', 'cold')
        del self.profiles['cold']['seed']
        self.loss = ('cold', 'drain')
        with self.assertRaisesRegex(ValueError, 'cold'):
            self.command('down')
        self.assertEqual(self.state['phase'], 'draining')
        self.assertIn('servers', self.api.objects)
        self.loss = None
        self.command('down')
        self.assertNotIn('servers', self.api.objects)
        self.assertEqual(self.calls.count(('cold', 'import')), 1)

    def test_lost_import_cannot_expose_a_key_or_create_a_second_placement(self):
        self.loss = ('cold', 'describe')
        with self.assertRaises(TimeoutError):
            self.command('pair', 'cold')
        self.assertEqual(self.state['modes']['cold']['stage'], 'importing')
        self.assertNotIn(('cold', 'start'), self.calls)
        self.assertNotIn('registrationDigest', self.state['modes']['cold'])
        with self.assertRaisesRegex(ValueError, 'cold'):
            self.command('down')
        self.assertIn('servers', self.api.objects)
        self.assertIn(('cold', 'drain'), self.calls)
        self.loss = None
        self.command('watch')
        self.assertEqual(self.calls.count(('cold', 'import')), 1)
        self.assertNotIn('servers', self.api.objects)

    def test_lost_start_never_repairs_a_missing_native_pin(self):
        self.loss = ('cold', 'start')
        with self.assertRaises(TimeoutError):
            self.command('pair', 'cold')
        self.loss = None
        pin = self.state['modes']['cold'].pop('registrationDigest')
        self.save()
        for command in ('pair', 'down', 'watch'):
            with self.assertRaisesRegex(ValueError, 'missing native registration pin'):
                self.command(command, 'cold' if command == 'pair' else None)
        self.assertEqual(self.calls.count(('cold', 'import')), 1)
        self.assertEqual(self.calls.count(('cold', 'start')), 1)
        self.assertIn('servers', self.api.objects)
        self.state['modes']['cold']['registrationDigest'] = pin
        self.save()
        self.command('down')
        self.assertNotIn('servers', self.api.objects)

    def test_cross_mode_drift_refused_before_start(self):
        self.qualified['seeded']['image'] = 'd' * 64
        with self.assertRaisesRegex(ValueError, 'qualifications'):
            self.command('pair', 'cold')
        self.qualified['seeded']['image'] = self.qualified['cold']['image']
        self.profiles['cold']['profile']['image'] = 'd' * 64
        with self.assertRaisesRegex(ValueError, 'unqualified'):
            self.command('pair', 'cold')
        self.assertNotIn(('cold', 'start'), self.calls)
        self.profiles['cold']['profile']['image'] = 'a' * 64
        self.command('down')
        self.assertIn(('cold', 'drain'), self.calls)

    def test_both_drains_latest_hold_and_both_archives_required(self):
        self.proven('cold')
        self.until.update(cold=98000, seeded=95000)
        self.command('finish', 'cold')
        self.proven('seeded')
        self.calls.clear()
        for mode in node.MODES:
            self.loss = (mode, 'drain')
            with self.assertRaisesRegex(ValueError, mode):
                self.command('revoke')
            self.assertEqual(self.state['phase'], 'draining')
            self.assertIn('servers', self.api.objects)
            self.assertTrue(all((m, 'drain') in self.calls for m in node.MODES))
            self.calls.clear()
        self.loss = None
        self.assertEqual(self.command('down')['until'], 98000)
        self.clock = 96000
        self.assertEqual(self.command('down')['phase'], 'retaining')
        self.clock = 98001
        self.command('down')
        self.loss = ('seeded', 'archive')
        with self.assertRaisesRegex(ValueError, 'seeded'):
            self.command('down')
        self.assertTrue((self.directory / 'cold/jobs.json').is_file())
        self.assertIn('servers', self.api.objects)
        self.loss = None
        self.command('down')
        self.assertTrue((self.directory / 'seeded/jobs.json').is_file())
        self.assertNotIn('servers', self.api.objects)

    def test_blocked_delete_rechecks_both_until_provider_intent(self):
        self.proven('cold')
        self.command('finish', 'cold')
        self.proven('seeded')
        self.api.objects['servers']['locked'] = True
        self.assertEqual(self.command('down')['phase'], 'deleting')
        self.assertNotIn('deleting', self.state)
        self.api.objects['servers']['locked'] = False
        self.calls.clear()
        self.pending['cold'] = [dict(submission='Late')]
        with self.assertRaisesRegex(ValueError, 'cold: .*ssh inspect --submission Late'):
            self.command('watch')
        self.assertIn('servers', self.api.objects)
        self.assertTrue(all((m, 'drain') in self.calls for m in node.MODES))
        self.pending['cold'].clear()
        self.command('watch')
        self.assertNotIn('servers', self.api.objects)
        self.calls.clear()
        self.command('watch')
        self.assertEqual(self.calls, [])

    def test_cannot_forget_cold_registration_or_ledger(self):
        self.proven('cold')
        self.command('finish', 'cold')
        self.proven('seeded')
        cold = self.state['modes']['cold']
        cold['count'] = 1
        self.save()
        with self.assertRaisesRegex(ValueError, 'cold: missing jobs'):
            self.command('down')
        self.assertIn('servers', self.api.objects)
        del self.state['modes']['cold']['registration']
        self.save()
        self.calls.clear()
        with self.assertRaisesRegex(ValueError, 'cold: missing journaled registration'):
            self.command('down')
        self.assertIn(('cold', 'drain'), self.calls)
        self.assertNotIn('registration', self.state['modes']['cold'])
        self.assertIn('servers', self.api.objects)

    def test_lost_shutdown_history_stays_blocked_across_retries(self):
        self.proven('cold')
        self.command('finish', 'cold')
        self.proven('seeded')
        del self.state['modes']['cold']['history']
        self.save()
        for command in ('down', 'watch'):
            with self.assertRaisesRegex(ValueError, 'cold: missing shutdown history'):
                self.command(command)
            self.assertEqual(self.state['modes']['cold']['stage'], 'stopped')
            self.assertNotIn('history', self.state['modes']['cold'])
            self.assertEqual(self.state['modes']['seeded']['stage'], 'stopped')
            self.assertIn('seeded', self.disabled)
            self.assertIn('servers', self.api.objects)

    def test_missing_cold_pin_blocks_switch_and_retirement(self):
        self.proven('cold')
        self.command('finish', 'cold')
        del self.state['modes']['cold']['registrationDigest']
        self.save()
        with self.assertRaisesRegex(ValueError, 'cold'):
            self.command('pair', 'seeded')
        self.assertNotIn(('seeded', 'prepare'), self.calls)
        with self.assertRaisesRegex(ValueError, 'missing native registration pin'):
            self.command('down')
        self.assertIn('servers', self.api.objects)

    def test_ready_mode_never_repins_after_a_failed_close(self):
        self.command('pair', 'cold')
        del self.state['modes']['cold']['registrationDigest']
        self.save()
        with self.assertRaisesRegex(ValueError, 'missing native registration pin'):
            self.command('prove', 'cold', grant='cold', after_fence=None)
        self.assertNotIn('proof', self.state['modes']['cold'])
        for command in ('down', 'watch'):
            with self.assertRaisesRegex(ValueError, 'missing native registration pin'):
                self.command(command)
            self.assertIn('servers', self.api.objects)
        self.assertEqual(self.calls.count(('cold', 'drain')), 2)

    def test_changed_native_registration_blocks_approval_and_deletion(self):
        self.command('pair', 'cold')
        host = self.host('cold')
        registration = host.paired / '.wharfie-builder/ssh-v1' / (host.state['registration']['placement'] + '.json')
        original = registration.read_bytes()
        registration.write_bytes(original + b' ')
        with self.assertRaisesRegex(ValueError, 'changed native registration'):
            self.command('prove', 'cold', grant='cold', after_fence=None)
        self.assertNotIn('proof', self.state['modes']['cold'])
        with self.assertRaisesRegex(ValueError, 'changed native registration'):
            self.command('down')
        self.assertIn(('cold', 'drain'), self.calls)
        self.assertIn('servers', self.api.objects)
        registration.write_bytes(original)
        self.command('down')
        self.assertNotIn('servers', self.api.objects)

    def test_private_export_joins_only_original_sidecars(self):
        self.proven('cold')
        handoff = self.command('handoff', 'cold', machine='1' * 64)
        host = self.host('cold')
        state = host.paired / '.wharfie-builder/ssh-v1'
        key, attempt, plan = 'Trial-A', 'a' * 32, 'f' * 64
        job = evidence.directory(job_path(state, key))
        request = dict(manifest=dict(files={'private-filename': 'private-source'}))
        lease.write(job / 'request', request)
        digest = sha((job / 'request').read_bytes())
        source = sha(encode(request['manifest']))
        settled = dict(submission=key, digest=digest, attempt=attempt, deadline=1500,
                       state='complete', outcome='success')
        lease.write(job / 'settled', settled)
        (job / 'attempt').write_bytes(attempt.encode())
        (job / 'deadline').write_bytes(encode(settled['deadline']))
        lease.write(job / 'record', dict(submission=key, digest=digest, plan_digest=plan,
                    registration=dict(config=self.profiles['cold'], identity=str(host.directory / 'controller'))))
        row = dict(settled, placement=self.profiles['cold']['placement'], releases=1)
        self.rows['cold'].append(row)
        trace = dict(kind='wharfie.builder.worker-timing', schemaVersion=1, operation='admit',
                     attempt=attempt, submission=key, requestDigest=digest, sourceDigest=source,
                     boot='00000000-0000-0000-0000-000000000000', pointsUs=dict(admit=1))
        name = attempt + '-admit.json'
        self.traces['cold'][name] = trace
        trace['pointsUs']['unexpected'] = 'private-source'
        with self.assertRaisesRegex(ValueError, 'worker timing'):
            self.command('finish', 'cold')
        del trace['pointsUs']['unexpected']
        preview = dict(kind='wharfie.builder.native-timing', schemaVersion=1, operation='plan',
                       registrationDigest=host.state['registrationDigest'], planDigest=plan, sourceDigest=source,
                       requestDigest=digest, elapsedUs=1, spans=[], truncated=False)
        file = state / f'timing-plan-{plan}.json'
        lease.write(file, dict(preview, messages='private-source'))
        with self.assertRaisesRegex(ValueError, 'unexpected evidence'):
            self.command('finish', 'cold')
        lease.write(file, preview)
        receipt = dict(kind='wharfie.builder.check.v2', source=source, recipe=native.MARGINAL,
                       project=self.project, image=self.qualified['cold']['image'], target=native.TARGET,
                       submission=key, digest=digest, attempt=attempt, exit_code=0,
                       seed=None, fresh=False, reused_dependency=False)
        check = dict(preview, operation='check', submission=key, attempt=attempt, placement=row['placement'],
                     project=self.project, image=receipt['image'], slots=2, loopback=False, exitCode=0, seed=None,
                     diagnosticDigest=None, receiptDigest=sha(native.encode_sorted(receipt)), inspections=1,
                     sentBytes=123, receivedBytes=234, truncated=True)
        lease.write(job / 'timing-check.json', dict(check, attempt='b' * 32))
        with self.assertRaisesRegex(ValueError, 'wrong check'):
            self.command('finish', 'cold')
        lease.write(job / 'timing-check.json', dict(check, receiptDigest='0' * 64))
        with self.assertRaisesRegex(ValueError, 'wrong check settlement'):
            self.command('finish', 'cold')
        lease.write(job / 'timing-check.json', check)
        self.command('finish', 'cold')
        trial = native.read(Path(handoff['header']))
        trial['edits'] = [dict(submission=key, attempt=attempt, planDigest=plan,
                               requestDigest=digest, sourceDigest=source, tree=0, edit=1,
                               registrationDigest=check['registrationDigest'], state='complete',
                               outcome='success', check=receipt, certified=True, stale=False, releases=1, exitCode=0)]
        root = host.directory / 'evidence'
        edit = native.bind(trial, root / 'state', root / 'worker')['edits'][0]
        native.validate(trial)
        self.assertEqual(edit['admit'], trace)
        self.assertEqual(edit['plan'], preview)
        self.assertEqual(edit['native'], check)
        self.assertIsNone(edit['execute'])
        for path in root.rglob('*'):
            if path.is_file():
                self.assertNotIn(b'private-', path.read_bytes())
                self.assertEqual(path.stat().st_mode & 0o077, 0)
        lease.write(file, dict(preview, elapsedUs=2))
        with self.assertRaisesRegex(ValueError, 'conflicting private evidence'):
            self.command('down')
        lease.write(file, preview)
        (job / 'deadline').write_bytes(b'0')
        with self.assertRaisesRegex(ValueError, 'conflicting native attempt or deadline'):
            self.command('down')
        self.assertIn('servers', self.api.objects)
        (job / 'deadline').write_bytes(encode(settled['deadline']))
        self.assertEqual(self.command('down')['until'], settled['deadline'] + 86400)

    def test_worker_projection_rejects_unsafe_paths_and_oversized_files(self):
        timing = evidence.directory(self.root / 'timing')
        (self.root / 'ingress').touch(mode=0o600)
        row = dict(submission='Id', digest='a' * 64, attempt='a' * 32, placement='host-a',
                   deadline=1234, state='complete', outcome='success', releases=1)
        service = SimpleNamespace(root=self.root, placement='host-a', db=Mock())
        service.db.execute.return_value = [row]
        (timing / 'unrelated').write_bytes(b'private')
        self.assertEqual(decode(worker_export.collect(service))['worker'], {})
        file = timing / (row['attempt'] + '-execute.json')
        lease.write(file, 'a' * 5000)
        with self.assertRaisesRegex(ValueError, 'oversized'):
            worker_export.collect(service)
        file.unlink()
        file.symlink_to(timing / 'unrelated')
        with self.assertRaises((ValueError, OSError)):
            worker_export.collect(service)
        row['attempt'] = '../unrelated'
        with self.assertRaisesRegex(ValueError, 'terminal'):
            worker_export.collect(service)
        subprocess.run(['/bin/bash', '-n', node.HERE / 'paired.sh'], check=True)
