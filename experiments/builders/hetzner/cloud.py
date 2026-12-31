"""One disposable pilot, scoped to the resource IDs and nonce of a single lease."""

from decimal import Decimal
from http.client import HTTPSConnection
from ipaddress import IPv4Address
import os
from pathlib import Path
import re
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from dispatch import decode, encode
from worker import regular, require, sha


RESOURCES = ('ssh_keys', 'firewalls', 'primary_ips', 'servers')
LIFETIME = 2 * 3600
IDLE = 15 * 60


class Rejected(ValueError):
    """A definitive rejection, as opposed to a lost write response."""


class Cloud:
    def __init__(self, path):
        if path is None:
            require(not sys.stdin.isatty(), 'pipe the project token from a private credential source')
            self.token = sys.stdin.buffer.read(257).strip()
        else:
            meta = path.lstat()
            require(meta.st_uid == os.getuid() and meta.st_mode & 0o777 == 0o600,
                    'expected an owner-only 0600 pilot token file')
            self.token = regular(path, 256).strip()
        require(re.fullmatch(rb'[a-zA-Z0-9]{64}', self.token), 'invalid pilot token file')
        self.binding = sha(self.token)

    def request(self, method, path, body=None):
        # Fixed origin, no redirects, environment credentials, proxies or write retries.
        conn = HTTPSConnection('api.hetzner.cloud', timeout=20)
        try:
            conn.request(method, '/v1/' + path, None if body is None else encode(body),
                         {'Authorization': b'Bearer ' + self.token, 'Content-Type': 'application/json'})
            response = conn.getresponse()
            if response.status in (400, 401, 403, 404, 405, 409, 422):
                raise Rejected(f'Hetzner rejected {method} {path}: HTTP {response.status}')
            require(200 <= response.status < 300,
                    f'uncertain Hetzner {method} {path}: HTTP {response.status}')
            data = response.read(8 * 1024 * 1024)
            return decode(data) if data else {}
        finally:
            conn.close()

    def items(self, kind, query=''):
        response = self.request('GET', kind + '?per_page=50' + query)
        require(response['meta']['pagination']['next_page'] is None,
                'pilot does not support paginated inventories')
        return response[kind]


def single(rows, key, expected):
    found = [row for row in rows if row[key] == expected]
    require(len(found) == 1, f'missing or ambiguous {expected}')
    return found[0]


def baseline(api):
    excluded = {}
    for kind in RESOURCES:
        rows = api.items(kind)
        require(all(type(row['id']) is int and row['id'] > 0
                    and 'wharfie-lease' not in row['labels'] for row in rows),
                'unexpected resource or another live pilot')
        excluded[kind] = sorted(row['id'] for row in rows)
    return excluded


def quote(api, sku):
    require(sku in ('cx43', 'cpx42'), 'only two-slot Helsinki x86 plans supported')
    server = single(api.items('server_types', '&name=' + sku), 'name', sku)
    region = single(server['locations'], 'name', 'hel1')
    require(region['available'] is True and region['deprecation'] is None
            and server['architecture'] == 'x86' and server['cores'] >= 6 and server['memory'] >= 16,
            'requested size unavailable in Helsinki; no automatic substitution')
    prices = api.request('GET', 'pricing')['pricing']
    currency = prices['currency']
    require(currency in ('USD', 'EUR'), 'unsupported billing currency')
    vm = single(prices['server_types'], 'name', sku)
    ip = single(prices['primary_ips'], 'type', 'ipv4')
    rates = [Decimal(single(item['prices'], 'location', 'hel1')['price_hourly']['gross'])
             for item in (vm, ip)]
    hourly = sum(rates)
    require(all(rate.is_finite() and rate > 0 for rate in rates) and hourly <= Decimal('0.15'),
            'hourly gross rate including IPv4 exceeds pilot limit')
    return dict(location='hel1', server_type=sku, currency=currency, hourly=str(hourly),
                estimated_27h=str(27 * hourly))


def rules(plan):
    address = IPv4Address(plan['source'])
    require(address.is_global and not address.is_multicast, 'supply your public SSH source IPv4')
    return [dict(direction='in', protocol='tcp', port='22', source_ips=[str(address) + '/32'])]


def specification(plan, kind, ids):
    name = plan['name']
    body = dict(name=name, labels={'wharfie-lease': name})
    if kind == 'ssh_keys':
        body.update(public_key=plan['admin'])
    elif kind == 'firewalls':
        body.update(rules=rules(plan))
    elif kind == 'primary_ips':
        body.update(type='ipv4', location='hel1', assignee_type='server', auto_delete=False)
    elif kind == 'servers':
        body.update(server_type=plan['quote']['server_type'], image='ubuntu-24.04',
                    location='hel1', start_after_create=True, ssh_keys=[ids['ssh_keys']],
                    firewalls=[dict(firewall=ids['firewalls'])],
                    public_net=dict(enable_ipv4=True, enable_ipv6=False, ipv4=ids['primary_ips']),
                    # The operator reads the public key in the authenticated VNC console.
                    # No private key, project input or cloud token belongs in user-data.
                    user_data='''#!/bin/sh
set -eu
mkdir -p /etc/issue.d
cut -d' ' -f2 /etc/ssh/ssh_host_ed25519_key.pub > /etc/issue.d/wharfie.issue
cat /etc/issue.d/wharfie.issue > /dev/tty1
''')
    else:
        raise ValueError('unexpected resource')
    return body


def validate(plan, kind, obj, ids):
    expected = specification(plan, kind, ids)
    require(type(obj['id']) is int and obj['id'] > 0 and obj['name'] == expected['name']
            and obj['labels'] == expected['labels'] and ids.get(kind, obj['id']) == obj['id'],
            f'unexpected {kind} identity or ownership')
    if kind == 'ssh_keys':
        require(obj['public_key'].split()[:2] == plan['admin'].split(), 'wrong administrator key')
    elif kind == 'firewalls':
        require(len(obj['rules']) == 1 and
                all(obj['rules'][0][key] == value for key, value in rules(plan)[0].items()),
                'unexpected access rule')
        targets = obj['applied_to']
        require(targets == [] or (len(targets) == 1 and targets[0]['type'] == 'server'
                and not targets[0].get('label_selector') and not targets[0].get('applied_to_resources')
                and 'servers' in ids and targets[0]['server']['id'] == ids['servers']),
                'expected a firewall directly attached to this server alone')
    elif kind == 'primary_ips':
        require(obj['type'] == 'ipv4' and obj['assignee_type'] == 'server' and obj['auto_delete'] is False
                and obj['location']['name'] == 'hel1'
                and obj['assignee_id'] in (None, ids.get('servers')), 'unexpected primary IP')
    else:
        net = obj['public_net']
        require(obj['server_type']['name'] == expected['server_type']
                and obj['location']['name'] == 'hel1' and obj['image']['name'] == expected['image']
                and net['ipv4']['id'] == ids['primary_ips'] and net.get('ipv6') is None
                and len(net['firewalls']) == 1 and net['firewalls'][0]['id'] == ids['firewalls']
                and not obj['volumes'] and not obj['private_net'], 'unexpected server configuration')


class Resources:
    """The caller holds the controller lock. Persist intent before each mutation."""
    def __init__(self, api, state, save):
        self.api, self.state, self.save = api, state, save
        self.plan, self.ids = dict(state['plan']), state['ids']
        if 'sshSource' in state:
            self.plan['source'] = state['sshSource']
        require(api.binding == self.plan['binding'], 'use the original dedicated project token')
        require(all(number not in self.plan['excluded'][kind] for kind, number in self.ids.items()),
                'pre-existing resources cannot belong to a lease')

    def inventory(self):
        found = {}
        for kind in RESOURCES:
            rows = [obj for obj in self.api.items(kind) if obj['id'] not in self.plan['excluded'][kind]]
            require(len(rows) <= 1, 'foreign resources in pilot project')
            if rows:
                require(kind in self.ids or self.state.get('creating') == kind,
                        'unrecorded resource in pilot project')
                found[kind] = rows[0]
        pending = self.state.get('creating')
        if pending:
            require(pending in found, 'create outcome unknown; keep inventory, never resend')
        observed = {**self.ids, **{k: v['id'] for k, v in found.items() if k not in self.ids}}
        for kind, obj in found.items():
            validate(self.plan, kind, obj, observed)
        missing = set(self.ids) - set(found) - set(self.state['removed'])
        require(missing <= {self.state.get('deleting')}, 'unexpected resource loss')
        if 'servers' in found:
            vm, ip = found['servers'], found['primary_ips']
            require(ip['assignee_id'] == vm['id'] and vm['public_net']['ipv4']['ip'] == ip['ip']
                    and self.state.get('address', ip['ip']) == ip['ip']
                    and found['firewalls']['applied_to'], 'wait for the original network attachments')
        if pending:
            self.ids[pending] = found[pending]['id']
            del self.state['creating']
            self.save()
        return found

    def create(self):
        require(self.state['phase'] == 'creating', 'not creating this lease')
        require(quote(self.api, self.plan['quote']['server_type']) == self.plan['quote'],
                'price changed; close this lease and preview a new one')
        for kind in RESOURCES:
            present = self.inventory()
            require(set(present) == set(self.ids), 'missing resource; never recreate in place')
            if kind in self.ids:
                continue
            require(time.time() < self.state['deadline'], 'lease expired')
            body = specification(self.plan, kind, self.ids)
            self.state['creating'] = kind
            self.save()
            try:
                reply = self.api.request('POST', kind, body)
            except Rejected:
                del self.state['creating']
                self.state['phase'] = 'deleting'
                self.save()
                raise
            resource_id = reply[kind[:-1]]['id']
            require(type(resource_id) is int and resource_id > 0 and resource_id not in self.plan['excluded'][kind],
                    'missing or pre-existing resource id')
            self.ids[kind] = resource_id
            del self.state['creating']
            self.save()
        self.state['phase'] = 'allocated'
        self.save()

    def address(self):
        found = self.inventory()
        vm, ip = found['servers'], found['primary_ips']
        require(vm['status'] == 'running' and vm['locked'] is False
                and vm['public_net']['firewalls'] == [dict(id=self.ids['firewalls'], status='applied')],
                'wait for the server, IPv4 and firewall to settle')
        return str(IPv4Address(ip['ip']))

    def move_source(self, source):
        """Replace the one SSH /32. On a lost reply only reconcile, never re-POST."""
        pending = self.state.get('moving')
        require(self.state['phase'] in ('allocated', 'installing', 'pairing', 'ready',
                                        'draining', 'retaining', 'archiving')
                or (self.state['phase'] == 'deleting' and pending is not None),
                'access changes require a live pilot')
        target = {**self.plan, 'source': source}
        desired = rules(target)
        require(pending in (None, source), 'finish the pending access change first')
        path = f"firewalls/{self.ids['firewalls']}"

        def attached(plan):
            obj = self.api.request('GET', path)['firewall']
            validate(plan, 'firewalls', obj, self.ids)
            require(obj['applied_to'],
                    'expected a firewall directly attached to this server alone')

        if pending is None:
            address = self.address()
            require(self.state.get('address', address) == address, 'IPv4 changed')
            attached(self.plan)
            if source == self.plan['source']:
                return
            self.state['moving'] = source
            self.save()
            try:
                self.api.request('POST', path + '/actions/set_rules', dict(rules=desired))
            except Rejected:
                del self.state['moving']
                self.save()
                raise
        attached(target)
        # Keep the original allocation plan and its approval digest immutable.
        self.state['sshSource'] = source
        self.plan['source'] = source
        del self.state['moving']
        self.save()

    def delete_one(self):
        require(self.state['phase'] == 'deleting', 'lease has not been released')
        present = self.inventory()
        for kind in reversed(RESOURCES):
            if kind not in self.ids or kind in self.state['removed']:
                require(kind not in present, 'deleted resource reappeared')
                continue
            if kind not in present:
                require(self.state.get('deleting') == kind, 'unexpected resource loss')
                self.state['removed'].append(kind)
                del self.state['deleting']
                self.save()
                continue
            obj = present[kind]
            if (obj.get('locked') or obj.get('status') == 'deleting'
                    or obj.get('assignee_id') is not None or obj.get('applied_to')):
                return
            # Pin the direct GET as well as the list result before deleting by ID.
            path = f'{kind}/{self.ids[kind]}'
            current = self.api.request('GET', path)[kind[:-1]]
            validate(self.plan, kind, current, self.ids)
            if kind == 'servers':
                require(current['locked'] is False and current['status'] != 'deleting'
                        and current['public_net']['ipv4']['ip'] == present['primary_ips']['ip'],
                        'server changed during deletion')
            require(not current.get('applied_to') and current.get('assignee_id') is None,
                    'still attached to a resource')
            self.state['deleting'] = kind
            self.save()
            self.api.request('DELETE', path)
            return
        require(not present, 'unsettled inventory')
        self.state['phase'] = 'closed'
        self.save()
