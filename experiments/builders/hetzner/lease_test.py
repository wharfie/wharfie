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

from dispatch import encode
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
        if method == 'DELETE':
            assert path == f"{kind}/{self.objects[kind]['id']}"
            if kind == 'servers':
                self.objects['primary_ips']['assignee_id'] = None
            del self.objects[kind]
            return {}
        assert method == 'POST' and kind not in self.objects
        obj = self.objects[kind] = dict(body, id=100 + len(self.objects))
        if kind == 'primary_ips':
            obj.update(location=LOCATION, ip='192.0.2.22', assignee_id=None)
        if kind == 'servers':
            ip = self.objects['primary_ips']
            ip['assignee_id'] = obj['id']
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
        self.plan = dict(name='mi-' + 'a' * 24, admin=PUBLIC, controller=PUBLIC, source='1.1.1.1',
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
            machine.retire.return_value = dict(placement='host-' + self.plan['name'], state='draining',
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

    def test_existing_resources_never_become_deletion_targets(self):
        self.api.objects['servers'] = dict(id=99, labels={}, name='original')
        self.plan['excluded'] = cloud.baseline(self.api)
        self.assertEqual(self.cloud.inventory(), {})
        self.state['ids']['servers'] = 99
        with self.assertRaisesRegex(ValueError, 'pre-existing'):
            cloud.Resources(self.api, self.state, Mock())
        self.assertEqual(self.api.writes, [])

    def test_only_approved_pair_and_public_material_cross_admin_ssh(self):
        pair = {'Cargo.toml': b'toml', 'Cargo.lock': b'lock'}
        manifest = dict(kind='wharfie.builder.candidate', registered=dict(protocol=2), source='commit',
                        hostChecksumsSha256='1' * 64)
        assets = {'builder-candidate.json': encode(manifest), 'wharfie-builder-host.tar.gz': b'kit'}
        sums = ''.join(f'{sha(data)}  {name}\n' for name, data in assets.items()).encode()
        for name, data in {**pair, **assets, 'SHA256SUMS': sums, 'controller': b'private',
                           'main.rs': b'not approved'}.items():
            (self.dir / name).write_bytes(data)
        installer = node.HERE / 'install.sh'
        subprocess.run(['/bin/bash', '-n', installer], check=True)
        self.plan.update(candidate=str(self.dir), project=marginal_project(pair), commit='commit',
                         sums=sha(sums), install=sha(installer.read_bytes()))
        self.state.update(address='192.0.2.1')
        self.state.update(pin=node.pin(self.state, KEY))
        with tarfile.open(fileobj=io.BytesIO(node.payload(self.state))) as tar:
            self.assertEqual(set(tar.getnames()), {'kit.tar.gz', 'kit.digest', 'install.sh', 'Cargo.toml',
                             'Cargo.lock', 'inputs.sha256', 'address', 'controller.pub', 'name', 'fingerprint', 'rate'})
            self.assertEqual(tar.extractfile('controller.pub').read(), PUBLIC.encode())
        (self.dir / 'Cargo.lock').write_bytes(b'different')
        with self.assertRaisesRegex(ValueError, 'unapproved Cargo'):
            node.payload(self.state)
        with self.assertRaises(ValueError):
            node.pin(self.state, 'not-a-console-key')
