"""One controller journal and a one-way cold -> seeded service transition."""

import re
import subprocess
import time

from dispatch import decode, encode, private
from hetzner import evidence
from hetzner.cloud import IDLE
from hetzner.node import Host, MODES
from latency.native import encode_sorted
from worker import regular, require, sha, withdrawal_requested


PILOT = '/root/wharfie-pilot'
FAILURES = (OSError, ValueError, TypeError, KeyError, AttributeError, IndexError, RecursionError,
            subprocess.SubprocessError)


def qualifications(host):
    raw = host.ssh(f'head -c 8193 {PILOT}/qualifications.json')
    require(len(raw) <= 8192, 'oversized qualifications')
    result = decode(raw)
    cold, seeded = result['cold'], result['seeded']
    require(set(result) == set(MODES) and re.fullmatch('[0-9a-f]{64}', cold['image'])
            and re.fullmatch('[0-9a-f]{64}', seeded['seed'])
            and cold == dict(image=cold['image'], project=host.plan['project'])
            and seeded == dict(cold, seed=seeded['seed'])
            and result == host.lease.get('qualifications', result),
            'need both original qualifications on one image and project')
    return result


def transition(host, action):
    # Both arguments are internal constants. SSH errors are redacted by Host.
    require(host.mode in MODES and action in ('prepare', 'start', 'seal', 'stop'), 'invalid transition')
    data = host.ssh(f'/bin/bash {PILOT}/paired.sh {action} {host.mode}', timeout=135)
    require(len(data) <= 8192, 'oversized service response')
    if action in ('prepare', 'seal'):
        return decode(data)
    require(not data, 'unexpected service output')


def remember(host, profile, save):
    host.validate_registration(profile)
    state = host.state
    # The installed ledger commits to the ordered config bytes.
    require(encode(state.get('registration', profile)) == encode(profile), 'registration changed')
    state['registration'] = profile
    save()
    evidence.preserve(host.directory / 'profile.json', profile)


def pair(host, save):
    lease, state = host.lease, host.state
    require(state['stage'] in ('new', 'preparing', 'importing', 'pairing'), 'mode already used; inspect status')
    if state['stage'] in ('importing', 'pairing'):
        require('registration' in state, 'missing journaled registration')
        require('ledgerDigest' in state, 'missing original ledger pin')
    if state['stage'] == 'pairing':
        require('registrationDigest' in state, 'missing native registration pin')
        host.registration_digest()
    if host.mode == 'seeded':
        previous = lease['modes']['cold']
        require(previous['stage'] == 'stopped' and previous.get('proof') == 'passed'
                and {'history', 'until', 'registration', 'registrationDigest', 'ledgerDigest', 'grant'} <= previous.keys(),
                'finish the approved cold mode first')
        # Check for late local sends as well as the remote predecessor check.
        cold = Host(host.directory.parent, lease, 'cold')
        cold.validate_registration(cold.state['registration'])
        cold.registration_digest()
        cold.stop_sends()
        require(sha(encode_sorted(evidence.export(cold))) == cold.state['history'],
                'cold ledger changed after shutdown')
    else:
        require(lease['modes']['seeded']['stage'] == 'new', 'cold cannot be reopened')
    lease['qualifications'] = qualifications(host)
    window(lease)
    for mode in MODES:
        root = private(host.directory.parent / mode)
        evidence.preserve(evidence.directory(root / 'evidence') / 'qualification.json',
                          lease['qualifications'][mode])
    if state['stage'] == 'new':
        # An interruption between these local mkdirs is still pre-publication.
        for path in (host.paired, host.store):
            require(not any(evidence.directory(path).iterdir()), 'unexpected prior client state')
        state.update(stage='preparing', count=0)
        lease.update(phase='pairing', mode=host.mode)
        lease.setdefault('active', int(time.time()))
        save()
    require(lease['mode'] == host.mode, 'wrong mode')
    private(host.paired)
    private(host.store)
    remember(host, transition(host, 'prepare'), save)
    # Check the actual service config and cutoff before enabling the unit.
    host.check_ledger()
    # Import is local. Pin the canonical native identity before the key can
    # be enabled, even if we lose the start or probe response.
    if state['stage'] != 'pairing':
        state['stage'] = 'importing'
        save()
        host.import_profile()
    digest = host.describe()['registrationDigest']
    require(all(digest != other.get('registrationDigest') for mode, other in lease['modes'].items()
                if mode != host.mode), 'reused registration')
    state.update(stage='pairing', registrationDigest=digest)
    save()
    window(lease)
    transition(host, 'start')
    host.probe()
    state['stage'] = 'ready'
    lease['phase'] = 'ready'
    save()
    window(lease)
    return host.grant('preview')


def window(lease):
    now = time.time()
    require(now < lease['deadline'] and now < lease.get('active', now) + IDLE, 'outside pilot window')


def expired(directory, lease, now):
    if now >= lease['deadline']:
        return True
    mode = lease.get('mode')
    if mode is None:
        return False
    state = lease['modes'][mode]
    if state['stage'] in ('ready', 'pairing'):
        try:
            activity = Host(directory, lease, mode).activity()
            count, busy = activity['count'], activity['busy']
            require(type(count) is int and count >= state['count'] and type(busy) is int
                    and 0 <= busy <= 2, 'invalid activity or worker history shrank')
            if busy or count > state['count']:
                state['count'], lease['active'] = count, now
        except FAILURES:
            if now < lease['active'] + IDLE:
                raise
            # An unreachable host must not keep a local grant open indefinitely.
    return now >= lease['active'] + IDLE


def close(host, save):
    """Seal against delayed starts first. Retry the same identity after lost replies."""
    state, lease = host.state, host.lease
    stage = state['stage']
    require(stage in ('preparing', 'importing', 'pairing', 'ready', 'closing', 'stopped', 'absent'),
            'unknown service state')
    # Preserve what was already published before the first close attempt.
    # A retry from 'closing' must not turn a missing pin into a lost import.
    origin = state.setdefault('closingFrom', stage)
    may_be_absent = origin == 'preparing' and 'registration' not in state
    # A failed recheck must not downgrade a known shutdown into a first
    # shutdown, where recording new terminal history would be allowed.
    if stage != 'stopped':
        state['stage'] = 'closing'
    save()
    try:
        profile = transition(host, 'seal')
        private(host.directory)
        require('registration' in state or may_be_absent, 'missing journaled registration')
        if stage == 'stopped':
            require('history' in state and 'until' in state, 'missing shutdown history')
        if state.get('proof') or origin in ('pairing', 'ready'):
            require('registrationDigest' in state, 'missing native registration pin')
        if origin in ('importing', 'pairing', 'ready'):
            require('ledgerDigest' in state, 'missing original ledger pin')
        if profile is None:
            require(may_be_absent
                    and not withdrawal_requested(host.directory / 'profile.json')
                    and not any(private(host.paired).iterdir()) and not any(private(host.store).iterdir()),
                    'missing original service')
            state['stage'] = 'absent'
            save()
            return
        remember(host, profile, save)
    except FAILURES:
        # Still close admissions and disable grants on the original pins.
        if 'registration' in state:
            host.retire()
        elif not may_be_absent:
            # A missing journal entry must block deletion, but the original
            # saved profile can still identify a ledger for emergency drain.
            # Do not restore the pin in the journal or authorize another use.
            try:
                saved = decode(regular(private(host.directory) / 'profile.json', 8192))
                host.validate_registration(saved)
            except FAILURES:
                host.stop_sends()
            else:
                host.state = dict(state, registration=saved)
                host.retire()
        raise
    drained = host.retire()
    require(drained['state'] in (('revoked',) if lease.get('revoke') else ('draining', 'revoked'))
            and type(drained['outstanding']) is int and drained['outstanding'] == 0
            and drained['placement'] == 'host-' + host.plan['name'], 'wrong drain evidence')
    until = drained['last_receipt_expiry']
    require(until is None or type(until) is int and 0 < until < 2**63, 'invalid receipt expiry')
    state['until'] = max(state.get('until', 0), until or 0)
    save()
    # Execution timing is published just after the terminal commit.
    evidence.await_publication(host)
    transition(host, 'stop')
    rows = evidence.export(host)
    # Revocation or pruning can erase payloads. Hold even if an older
    # service reports no remaining receipts.
    for row in rows:
        if row['state'] == 'complete' and row['outcome'] in ('success', 'compile-error'):
            state['until'] = max(state['until'], row['deadline'] + 86400)
    history = sha(encode_sorted(rows))
    require(state.get('history', history) == history, 'terminal ledger changed')
    if state.get('proof') == 'passed':
        evidence.retirement(host, drained, rows)
    state.update(stage='stopped', count=len(rows), history=history)
    save()


def all_modes(directory, lease, operation):
    failures = []
    # Close the current mode before rechecking its predecessor. Continue
    # on either failure, but never promote a partial result to deletion.
    for mode in sorted(MODES, key=lambda name: name != lease.get('mode')):
        try:
            state = lease['modes'][mode]
            if state == dict(stage='new'):
                base = private(directory / mode)
                require(lease.get('mode') != mode
                        and (mode != 'cold' or lease['modes']['seeded'] == dict(stage='new'))
                        and not any(withdrawal_requested(base / name) for name in
                                    ('profile.json', 'proof.json', 'jobs.json', 'evidence/header.json'))
                        and all(not withdrawal_requested(base / path) or not any(private(base / path).iterdir())
                                for path in ('paired', 'dispatch')),
                        'lost service history')
                continue  # bootstrap alone cannot install a placement
            operation(Host(directory, lease, mode))
        except FAILURES as error:
            reason = str(error) if type(error) is ValueError else 'operation unconfirmed'
            failures.append(f'{mode}: {reason}')
    require(not failures, '; '.join(failures))


def retire(directory, lease, cloud, now):
    all_modes(directory, lease, lambda host: close(host, cloud.save))
    if 'moving' in lease:
        cloud.move_source(lease['moving'])
    until = max(lease.get('until', 0), *(state.get('until', 0) for state in lease['modes'].values()))
    if now < until:
        lease.update(phase='retaining', until=until)
    else:
        def archive(host):
            if host.state['stage'] == 'absent':
                return
            host.stop_sends()
            if 'registrationDigest' in host.state:
                host.registration_digest()
            rows = host.archive()
            require(sha(encode_sorted(rows)) == host.state['history'], 'ledger changed during archival')
            evidence.preserve(host.directory / 'jobs.json', rows)
        all_modes(directory, lease, archive)
        lease['phase'] = 'deleting'
    cloud.save()
