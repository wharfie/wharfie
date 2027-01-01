"""Offline allocation, release, crash recovery and bootstrap boundaries."""

import base64
from copy import deepcopy
import io
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import Mock, patch

from dispatch import decode, encode
from hetzner import cloud, lease, node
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
        (self.dir / 'Cargo.lock').write_bytes(b'different')
        with self.assertRaisesRegex(ValueError, 'unapproved Cargo'):
            node.payload(self.state)
        with self.assertRaises(ValueError):
            node.pin(self.state, 'not-a-console-key')
