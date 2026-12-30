"""Offline cases for measure.py.

No Cargo, SSH, Docker or native recorder. Every timing and charge that a test
writes is invented, and stays in a temporary directory."""

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

import decide
import measure
from dispatch import capabilities, encode, identity, job_path, pack
from remote import Host
from supervisor import Supervisor
from worker import CHECK, DISPATCH, MIB, TARGET, sha


HERE = Path(__file__).resolve().parent
BASELINE = HERE.parent / 'macos-arm64.jsonl'
SYSTEM = 'macOS-26.6-arm64-arm-64bit'  # The committed baseline's laptop.
KEY = b'\0\0\0\x0bssh-ed25519\0\0\0\x20' + bytes(32)
SEED = '5e' * 32


def receipt(plan, key, attempt, digest, broken):
    return dict(identity(plan, key, attempt), kind='wharfie.builder.check.v1', digest=digest,
                seed=plan.get('seed'), reused_dependency='seed' in plan,
                exit_code=101 if broken else 0, fresh=None if broken else False)


# Follows the check process protocol. The profile names the submissions that fail.
STUB = '''
import json, subprocess, sys
spec = json.load(open(sys.argv[-1]))
print('ready', flush=True)
if sys.stdin.readline() != 'go\\n':
    sys.exit(1)
log = open(spec['log'], 'w')
def emit(**row):
    log.write(json.dumps(row) + '\\n')
    log.flush()
fault = spec['profile'].get(spec['submission'].partition('-worktree-')[2])
emit(event='exchange', op='submit', releases=0)
if fault == 'hang':
    subprocess.run([sys.executable, '-c', 'import time; time.sleep(600)'])
if fault == 'lost':
    emit(event='error', message='uncertain SSH result; inspect by ID')
    sys.exit(1)
if fault == 'replace-client':
    with open(spec['client'], 'w') as client:
        client.write('rebuilt')
subprocess.run([sys.executable, '-c', 'import time\\nwhile time.process_time() < 0.2: pass'], check=True)
emit(event='exchange', op='inspect', releases=1)
emit(event='done')
'''


class Case(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.state = self.root / '.wharfie-builder'
        self.state.mkdir(mode=0o700)
        home = patch.dict(os.environ, HOME=str(self.root))
        home.start()
        self.addCleanup(home.stop)
        self.hashes, self.diagnostic = decide.fixture()


class MeasureCheckTests(Case):
    """One check through the real Host and supervisor exchange, without a compiler."""

    def prepare(self, broken, seed=None):
        self.profile = dict(destination='SHA256:' + sha(KEY), image='0123456789abcdef' * 4, target=TARGET,
                            max_seconds=300, max_bytes=MIB, micros_per_second=0)
        policy = dict(slots=2, builds=True, **({'seed': seed} if seed else {}))
        server = self.root / 'service'
        server.mkdir(mode=0o700)
        (server / 'config.json').write_bytes(encode(dict(policy, placement='host-forge', profile=self.profile)))
        (self.state / 'host-forge.json').write_bytes(encode(self.profile))
        (self.state / 'host-forge.ssh.json').write_bytes(encode(dict(
            policy, user='worker', host='example.invalid', identity=str(self.root / 'unused'),
            public_key='ssh-ed25519 ' + base64.b64encode(KEY).decode())))
        service = Supervisor(server, initialize=True)
        self.addCleanup(service.db.close)
        app = measure.bench.copy_fixture(self.root, 'worktree-0')
        if broken:
            main = app / 'src/main.rs'
            main.write_bytes(main.read_bytes().replace(b'words.len()', b'words.lun()'))
        self.service = service
        self.spec = dict(client='unused', host='forge', seed=seed, profile=self.profile,
                         submission='edit-one', root=str(app), files=self.hashes[broken],
                         diagnostic=self.diagnostic if broken else None, wait_s=60, poll_s=0)
        self.calls = 0
        self.line = self.diagnostic['line']
        self.events = []
        popen = subprocess.Popen

        def loopback(argv, **kwargs):
            self.assertEqual(argv[-1], 'wharfie-builder-host exchange')
            self.advance(broken)
            return popen([sys.executable, '-B', HERE.parent / 'supervisor.py', server, 'exchange'], **kwargs)

        for target, replacement in (('remote.subprocess.Popen', loopback), ('measure.record', self.record)):
            change = patch(target, side_effect=replacement)
            change.start()
            self.addCleanup(change.stop)

    def record(self, spec):
        """Write what the native recorder would, from the edited worktree."""
        source = {name: (Path(spec['root']) / name).read_bytes() for name in sorted(spec['files'])}
        manifest = dict(files={name: dict(sha256=sha(data), mode=0o600, size=len(data))
                               for name, data in source.items()},
                        excluded=['0' * 64], bytes=sum(map(len, source.values())))
        plan = dict(recipe=CHECK, policy=DISPATCH, **({'seed': spec['seed']} if spec['seed'] else {}),
                    placement='host-forge', profile=self.profile, manifest=manifest,
                    expires=int(time.time()) + 600)
        job = job_path(self.state, spec['submission'])
        job.mkdir(mode=0o700)
        (job / 'blobs').mkdir(mode=0o700)
        (job / 'request').write_bytes(encode(plan))
        for data in source.values():
            (job / 'blobs' / sha(data)).write_bytes(data)
        return dict(kind='wharfie.builder.job', schemaVersion=1, submission=spec['submission'],
                    placement='host-forge', digest=sha(encode(plan)), state='recorded')

    def advance(self, broken):
        """Queued for the first inspection, diagnosed by the second and settled by the third."""
        self.calls += 1
        self.service.tick()
        key = self.spec['submission']
        ledger = self.service.ledger
        if self.calls == 3:
            attempt = ledger.inspect(key)['attempt']
            self.assertTrue(ledger.claim(key, attempt))
            if broken:
                host = Host(self.state, key)
                self.service.db.execute('INSERT INTO diagnostics VALUES(?,?)', (attempt, encode(dict(
                    submission=key, digest=host.digest, attempt=attempt,
                    sourceDigest=identity(host.plan, key, attempt)['source'], path='src/main.rs',
                    line=self.line, column=20, code='E0599', message='no method named `lun`'))))
        if self.calls == 4:
            host = Host(self.state, key)

            def publish(db, winner):
                proof = receipt(host.plan, key, winner['attempt'], host.digest, broken)
                db.execute('UPDATE payloads SET receipt=?, expires=? WHERE attempt=?',
                           (encode(proof), int(time.time()) + 900, winner['attempt']))

            ledger.settle(key, ledger.inspect(key)['attempt'],
                          'compile-error' if broken else 'success', stopped=True, publish=publish)

    def check(self):
        measure.check(self.spec, lambda event, **fields: self.events.append(dict(event=event, **fields)))
        self.assertEqual(measure.check_exchanges(self.events, self.spec['wait_s']), self.events[1]['request'])
        return self.events[-1]

    def test_first_diagnostic_is_timed_before_completion_and_bytes_are_counted(self):
        self.prepare(broken=True)
        done = self.check()
        self.assertEqual([e['event'] for e in self.events], ['start', 'recorded'] + ['exchange'] * 4 + ['done'])
        exchanges = self.events[2:-1]
        self.assertEqual([e['op'] for e in exchanges], ['submit'] + ['inspect'] * 3)
        self.assertEqual(done['diagnostic_s'], exchanges[2]['at_s'])
        self.assertEqual(done['elapsed_s'], exchanges[3]['at_s'])
        self.assertLess(done['diagnostic_s'], done['elapsed_s'])
        self.assertEqual(done['reply']['digest'], sha(self.events[1]['request'].encode()))
        host = Host(self.state, 'edit-one')
        inspect = encode(dict(op='inspect', submission='edit-one', digest=host.digest, attempt=None))
        sent = len(pack(host.job, host.receipt, host.profile, host.placement)) + 1 + 3 * (len(inspect) + 1)
        self.assertEqual(exchanges[-1]['sent_bytes'], sent)
        self.assertGreater(exchanges[-1]['received_bytes'], 4 * len(encode(self.service.status())))
        self.assertEqual(done['transfer_bytes'], sent + exchanges[-1]['received_bytes'])

    def test_seeded_fix_binds_the_registered_seed_and_has_no_diagnostic(self):
        self.prepare(broken=False, seed=SEED)
        done = self.check()
        self.assertEqual((done['reply']['outcome'], done['diagnostic_s']), ('success', None))
        self.assertEqual(json.loads(self.events[1]['request'])['seed'], SEED)
        self.assertEqual(done['capability']['seed'], SEED)

    def test_error_on_another_line_is_not_the_diagnostic(self):
        self.prepare(broken=True)
        self.line += 1
        with self.assertRaisesRegex(ValueError, 'unexpected diagnostics'):
            self.check()
        self.assertEqual(self.events[-1]['event'], 'exchange')

    def test_recording_of_another_edit_or_seed_is_never_sent(self):
        self.prepare(broken=True)
        for name, change in (('edit-two', dict(files=self.hashes[False])), ('edit-three', dict(seed=SEED))):
            spec = dict(self.spec, submission=name)
            recorded = self.record(spec)
            self.spec = dict(spec, **change)
            with self.subTest(change=list(change)), patch('measure.record', return_value=recorded), \
                    self.assertRaisesRegex(ValueError, 'not this edit'):
                self.check()
            self.spec = spec
        self.assertEqual(self.calls, 0)

    def test_expired_wait_sends_nothing_more(self):
        self.prepare(broken=True)
        self.spec['wait_s'] = 0
        with self.assertRaisesRegex(ValueError, 'wait expired'):
            self.check()
        self.assertEqual(self.calls, 0)


class MeasureTrialTests(Case):
    """Real processes and wait4 with a stub in place of each check."""

    def trial(self, faults=None, wait=60, command=None, client=None):
        stub = self.root / 'stub.py'
        stub.write_text(STUB)
        directory = self.root / 'trees'
        directory.mkdir()
        self.path = self.root / 'trial.raw.jsonl'
        raw = measure.Raw(self.path)
        self.addCleanup(raw.stream.close)
        header = dict(kind=measure.RAW, schemaVersion=1, evidence='synthetic', run='0123456789ab',
                      mode='cold', seed=None, placement='host-forge', profile=faults or {}, pairs=5,
                      wait_s=wait, poll_s=0.1)
        if client:
            header['client_sha256'] = sha(client.read_bytes())
        result = measure.measure(raw, header, str(client or self.root / 'missing-client'), directory,
                                  command or (sys.executable, '-B', str(stub)))
        rows, _ = measure.load_raw(self.path)
        return result, rows

    def fenced(self, state='cancelled'):
        return patch('measure.withdraw', side_effect=lambda name: dict(
            submission=name, state=state, reply=None, errors=[]))

    def test_complete_trial_counts_child_cpu_and_plans_before_starting(self):
        result, rows = self.trial()
        self.assertEqual(result, ('complete', None, []))
        self.assertTrue(measure.complete(rows))
        checks = [r for r in rows if r['record'] == 'check']
        self.assertEqual(sorted((r['worker'], r['edit']) for r in checks),
                         [(w, e) for w in decide.WORKERS for e in range(12)])
        names = [(r['record'], r.get('submission')) for r in rows]
        for row in checks:
            self.assertTrue(row['passed'])
            self.assertGreaterEqual(row['cpu_s'], 0.2)  # Spent only by the check's own child.
            self.assertGreater(row['max_rss_bytes'], 0)
            self.assertLess(names.index(('planned', row['submission'])),
                            names.index(('check', row['submission'])))

    def test_lost_reply_stops_after_the_edit_and_fences_only_that_id(self):
        with self.fenced() as fence:
            result, rows = self.trial({'1-2': 'lost'})
        self.assertEqual(result, ('incomplete', 'edit 2 failed', []))
        fence.assert_called_once_with('latency-0123456789ab-worktree-1-2')
        self.assertEqual(max(r['edit'] for r in rows if r['record'] == 'planned'), 2)
        self.assertEqual([r['passed'] for r in rows if r['record'] == 'check'], [True] * 5 + [False])
        self.assertEqual([r['record'] for r in rows[-2:]], ['cancel', 'end'])
        self.assertFalse(measure.complete(rows))

    def test_changed_client_stops_before_another_edit(self):
        client = self.root / 'client'
        client.write_text('first version')
        result, rows = self.trial({'0-0': 'replace-client'}, client=client)
        self.assertEqual(result, ('incomplete', 'recorder changed during trial', []))
        self.assertEqual(len(measure.submissions(rows)), 2)

    def test_failed_raw_write_cannot_prevent_fencing_a_lost_reply(self):
        write = measure.Raw.__call__

        def fail_checks(raw, record, **fields):
            if record == 'check':
                raise OSError('disk full')
            write(raw, record, **fields)

        with patch.object(measure.Raw, '__call__', fail_checks), self.fenced('unresolved') as fence, \
                patch('sys.stderr'):
            result, rows = self.trial({'0-0': 'lost', '1-0': 'lost'})
        self.assertEqual(result[:2], ('incomplete', 'disk full'))
        self.assertEqual(result[2], measure.submissions(rows))
        self.assertEqual(fence.call_count, 2)

    def test_missing_spool_does_not_disprove_a_logged_submission(self):
        with self.fenced('not-recorded'):
            result, rows = self.trial({'0-0': 'lost', '1-0': 'lost'})
        self.assertEqual(result[2], measure.submissions(rows))

    def test_hung_check_is_killed_recorded_and_reported_when_unresolved(self):
        with patch('measure.GRACE_S', 0), self.fenced('unresolved'):
            result, rows = self.trial({'0-0': 'hang'}, wait=5)
        name = 'latency-0123456789ab-worktree-0-0'
        self.assertEqual(result[0], 'incomplete')
        self.assertIn(name, result[2])
        row = next(r for r in rows if r['record'] == 'check' and r['submission'] == name)
        self.assertEqual((row['passed'], row['overdue'], row['exit_status']), (False, True, -signal.SIGKILL))
        self.assertEqual(row['events'][0]['op'], 'submit')

    def test_interrupt_keeps_and_fences_both_checks(self):
        with patch.object(measure.Check, 'go', side_effect=KeyboardInterrupt), self.fenced() as fence:
            result, rows = self.trial()
        self.assertEqual(result[:2], ('incomplete', 'interrupted'))
        self.assertEqual(fence.call_count, 2)
        self.assertEqual([r['passed'] for r in rows if r['record'] == 'check'], [False, False])

    def test_real_check_process_reports_a_missing_recorder_without_a_fallback(self):
        result, rows = self.trial(command=measure.CHILD)
        self.assertEqual(result, ('incomplete', 'edit 0 failed', []))
        for row in rows:
            if row['record'] == 'check':
                self.assertEqual([e['event'] for e in row['events']], ['start', 'error'], row['stderr'])
            if row['record'] == 'cancel':
                self.assertEqual(row['state'], 'not-recorded')

    def test_withdrawal_repeats_until_acknowledged_but_has_a_limit(self):
        job_path(self.state, 'one').mkdir(mode=0o700)
        with patch.object(Path, 'lstat', side_effect=PermissionError('spool unavailable')):
            self.assertEqual(measure.withdraw('one')['state'], 'unresolved')
        with patch('measure.Host') as host, patch('measure.time.sleep'):
            request = host.return_value.request
            request.side_effect = [OSError('connection lost'), dict(state='stopping', releases=0),
                                   dict(state='cancelled', releases=1)]
            result = measure.withdraw('one')
            self.assertEqual((result['state'], result['errors']), ('cancelled', ['connection lost']))
            self.assertEqual([call.args[0] for call in request.call_args_list], ['cancel', 'cancel', 'inspect'])
            # A missing SSH file is not evidence that the job never started.
            request.reset_mock()
            request.side_effect = FileNotFoundError('missing ssh')
            self.assertEqual(measure.withdraw('one')['state'], 'unresolved')
            self.assertEqual(request.call_count, 3)

    def test_run_refuses_bad_setup_before_creating_a_record(self):
        output = self.root / 'new.raw.jsonl'
        (self.state / 'host-forge.json').write_text('{}')

        def refuse(message, slots=2, **changes):
            (self.state / 'host-forge.ssh.json').write_bytes(encode(dict(slots=slots, host='example.invalid')))
            args = dict(host='forge', mode='seeded', client=Path(sys.executable), baseline=BASELINE,
                        output=output, pairs=5, wait=960, poll=0.5)
            with self.assertRaisesRegex(ValueError, message):
                measure.run(argparse.Namespace(**dict(args, **changes)))
            self.assertFalse(output.exists())

        with patch('measure.platform.platform', return_value='another laptop'):
            refuse('same laptop')
        with patch('measure.platform.platform', return_value=SYSTEM), patch.dict(os.environ, GITHUB_ACTIONS=''):
            refuse('two slots', slots=1)
            refuse('no dependency seed')
            refuse('5 to 50', pairs=4)
            refuse('--poll', poll=0)
            refuse('raw.jsonl', output=self.root / 'new.jsonl')

    def test_laptop_trial_refuses_local_numeric_addresses_before_collecting(self):
        (self.state / 'host-forge.json').write_text('{}')
        for host in ('0.0.0.0', '2130706433', '0177.0.0.1', 'forge.localhost.'):
            (self.state / 'host-forge.ssh.json').write_bytes(encode(dict(host=host, slots=2)))
            args = argparse.Namespace(host='forge', mode='cold', client=Path(sys.executable),
                                      baseline=BASELINE, output=self.root / f'{host}.raw.jsonl',
                                      pairs=5, wait=960, poll=0.5)
            with self.subTest(host=host), patch('measure.platform.platform', return_value=SYSTEM), \
                    patch.dict(os.environ, GITHUB_ACTIONS=''), patch('measure.signal.signal'), \
                    patch('measure.measure', return_value=('incomplete', None, [])) as collect, \
                    self.assertRaisesRegex(ValueError, 'loopback'):
                measure.run(args)
            collect.assert_not_called()


class MeasureBindTests(Case):
    def setUp(self):
        super().setUp()
        self.rustc = self.root / 'rustc'
        self.rustc.write_text(f'rustc 1.100.1\nhost: {TARGET}\nrelease: 1.100.1\n')
        self.output = self.root / 'trial.jsonl'
        self.raw = self.write()

    def write(self, run='a' * 12, mode='seeded', edits=12, evidence='measured'):
        """Write a run. Fewer than twelve edits makes it incomplete, its last check cancelled."""
        seed = SEED if mode == 'seeded' else None
        rows = [dict(record='header', kind=measure.RAW, schemaVersion=1, evidence=evidence, run=run,
                      mode=mode, seed=seed, placement='host-forge', system=SYSTEM, pairs=5,
                      client_sha256='ab' * 32, python='3.13.0', wait_s=960, poll_s=0.5,
                     baseline=hashlib.sha256(BASELINE.read_bytes()).hexdigest())]
        for edit in range(edits):
            broken = edit % 2 == 0
            plan = json.loads((HERE / 'recorded-request').read_text())
            plan.update(policy=DISPATCH, placement='host-forge', **({'seed': seed} if seed else {}))
            plan['manifest']['excluded'] = ['0' * 64]
            plan['profile'].update(destination='SHA256:' + 'A' * 43, image='0123456789abcdef' * 4)
            rows[0]['profile'] = plan['profile']
            cap = capabilities(dict(placement='host-forge', profile=plan['profile'], slots=2,
                                    seed=SEED, builds=True), 'accepting')
            for name, digest in self.hashes[broken].items():
                plan['manifest']['files'][name]['sha256'] = digest
            request = json.dumps(plan)
            planned, checked = [], []
            for worker in decide.WORKERS:
                where = dict(submission=f'latency-{run}-{worker}-{edit}', worker=worker, edit=edit,
                             broken=broken)
                key = where['submission']
                attempt, digest = sha(key.encode())[:32], sha(request.encode())
                proof = receipt(plan, key, attempt, digest, broken)
                diagnostic = dict(self.diagnostic, column=20, sourceDigest=proof['source'],
                                  attempt=attempt, submission=key, digest=digest)
                planned.append(dict(record='planned', **where))
                outcome = 'compile-error' if broken else 'success'
                checked.append(dict(record='check', passed=True, exit_status=0, overdue=False,
                    cpu_s=0.01, max_rss_bytes=9_000_000, events=[
                    dict(event='start', monotonic_s=100 + 10 * edit, startup_cpu_s=0.005),
                    dict(event='recorded', at_s=0.1, request=request, digest=digest),
                    dict(event='exchange', op='submit', attempt=attempt, state='queued', releases=0,
                         outcome=None, at_s=1, sent_bytes=26000, received_bytes=1000, diagnostics=[]),
                    dict(event='exchange', op='inspect', attempt=attempt, state='claimed', releases=0,
                         outcome=None, at_s=3, sent_bytes=26500, received_bytes=2000,
                         diagnostics=[self.diagnostic] if broken else []),
                    dict(event='exchange', op='inspect', attempt=attempt, state='complete', releases=1,
                         outcome=outcome, at_s=7, sent_bytes=27000, received_bytes=3000,
                         diagnostics=[self.diagnostic] if broken else []),
                    dict(event='done', elapsed_s=7.0, diagnostic_s=3.0 if broken else None,
                         transfer_bytes=30_000, capability=cap,
                         reply=dict(digest=digest, attempt=attempt, check=proof, releases=1,
                                    state='complete', submission=key, placement=plan['placement'],
                                    outcome=outcome, diagnostics=[diagnostic] if broken else []))],
                    **where))
            rows.extend(planned + checked)
        whole = edits == 12
        if not whole:
            rows.append(dict(record='cancel', submission=rows[-1]['submission'], state='cancelled'))
        rows.append(dict(record='end', status='complete' if whole else 'incomplete', unresolved=[]))
        path = self.root / f'{run}.raw.jsonl'
        path.write_text(''.join(json.dumps(row) + '\n' for row in rows))
        return path

    def bill(self, *others, micros=1000, **changes):
        compute = {}
        for path in (self.raw, *others):
            compute.update({name: micros for name in measure.submissions(measure.load_raw(path)[0])})
        bill = dict(kind=measure.BILLING, schemaVersion=1, evidence='observed',
                    raw=measure.load_raw(self.raw)[1], source='invented for this test',
                    compute_micros=compute, waste_micros=dict(idle=5, cancelled=0, failed_launches=0),
                    other_micros=dict(storage=7, network=8, logs=9))
        path = self.root / 'billing.json'
        path.write_text(json.dumps(dict(bill, **changes), indent=2))
        return path

    def bind(self, billing):
        measure.bind(self.raw, BASELINE, billing, self.rustc, self.output)
        return decide.decide(BASELINE, [self.output])['placements']['host-forge']

    def refuse(self, message, billing):
        with self.assertRaisesRegex(ValueError, message):
            self.bind(billing)
        self.assertFalse(self.output.exists())

    def test_bound_trial_is_accepted_and_still_needs_the_other_mode(self):
        result = self.bind(self.bill())
        self.assertEqual((result['decision'], result['missing']), ('absent-data', ['cold']))
        report = result['trials']['seeded']
        self.assertEqual((report['missed'], report['useful_edits'], report['transfer_bytes']),
                         ([], 24, 24 * 30_000))
        self.assertEqual(report['waste_micros'], dict(idle=5, cancelled=0, failed_launches=0))
        with self.assertRaises(FileExistsError):
            self.bind(self.bill())

    def test_cold_run_can_omit_the_hosts_registered_seed(self):
        self.raw = self.write(mode='cold')
        self.assertEqual(self.bind(self.bill())['missing'], ['seeded'])

    def test_incomplete_runs_beside_it_must_be_charged_as_waste(self):
        failed = self.write('b' * 12, edits=1)
        self.write('c' * 12, mode='cold', edits=1)  # Belongs to the other trial.
        self.refuse('compute_micros is missing', self.bill())
        report = self.bind(self.bill(failed))['trials']['seeded']
        self.assertEqual(report['waste_micros'], dict(idle=5, cancelled=1000, failed_launches=1000))

    def test_missing_plans_cannot_hide_waste_from_an_incomplete_run(self):
        failed = self.write('b' * 12, edits=1)
        rows, _ = measure.load_raw(failed)
        failed.write_text(''.join(json.dumps(r) + '\n' for r in rows if r['record'] != 'planned'))
        self.refuse('missing planned submission', self.bill())

    def test_a_second_complete_run_cannot_be_ignored(self):
        self.write('b' * 12)
        self.refuse('second complete run', self.bill())

    def test_bind_rejects_another_attempt_even_with_identical_source(self):
        rows, _ = measure.load_raw(self.raw)
        checks = [row for row in rows if row['record'] == 'check']
        checks[0]['events'][-1]['reply']['check'] = checks[1]['events'][-1]['reply']['check']
        self.raw.write_text(''.join(json.dumps(row) + '\n' for row in rows))
        self.refuse('wrong check identity', self.bill())

    def test_binding_requires_matching_host_and_dispatch_profile(self):
        for change in ('profile', 'seed', 'cargo', 'slots'):
            with self.subTest(change=change):
                self.output = self.root / f'{change}.jsonl'
                rows, _ = measure.load_raw(self.write())
                if change == 'profile':
                    rows[0]['profile']['max_seconds'] = 777
                for row in rows:
                    if row['record'] == 'check':
                        host = row['events'][-1]['capability']
                        host[change] = dict(profile=rows[0]['profile'], seed='ab' * 32,
                                            cargo='1.99.0', slots=1)[change]
                self.raw.write_text(''.join(json.dumps(row) + '\n' for row in rows))
                self.refuse('host', self.bill())

    def test_binding_cannot_override_the_exchange_history(self):
        for change in (lambda r: r.update(overdue=True), lambda r: r.update(exit_status=1),
                       lambda r: r['events'][1].update(digest='1' * 64),
                       lambda r: r['events'][2].update(attempt='b' * 32),
                       lambda r: r['events'].pop(3),
                       lambda r: r['events'][-1].update(diagnostic_s=1),
                       lambda r: r['events'][-1].update(elapsed_s=4),
                       lambda r: r['events'][-1].update(transfer_bytes=1)):
            rows, _ = measure.load_raw(self.write())
            change(next(r for r in rows if r['record'] == 'check'))
            self.raw.write_text(''.join(json.dumps(row) + '\n' for row in rows))
            self.refuse('checks|exchange', self.bill())

    def test_planned_worktrees_and_edits_must_match_the_checks(self):
        rows, _ = measure.load_raw(self.raw)
        rows[1]['worker'] = rows[2]['worker']
        self.raw.write_text(''.join(json.dumps(row) + '\n' for row in rows))
        self.refuse('missing or failed checks', self.bill())
        rows, _ = measure.load_raw(self.write())
        for row in rows:
            if row.get('edit') in (0, 2):  # Exchange a warm sample with one outside the latency gate.
                row['edit'] = 2 - row['edit']
        self.raw.write_text(''.join(json.dumps(row) + '\n' for row in rows))
        self.refuse('missing or failed checks', self.bill())

    def test_charges_must_be_observed_for_this_run(self):
        compute = dict(json.loads(self.bill().read_text())['compute_micros'])
        name = next(iter(compute))
        for changes, message in ((dict(evidence='estimated'), 'not observed'),
                                 (dict(raw='0' * 64), 'another run'), (dict(source=' '), 'billing source'),
                                 (dict(compute_micros=dict(compute, **{name: None})), 'no observed charge'),
                                 (dict(compute_micros=dict(compute, unknown=1)), 'extra unknown'),
                                 (dict(waste_micros=dict(idle=0)), 'waste_micros is missing'),
                                 (dict(other_micros=None), 'missing other_micros')):
            with self.subTest(changes=list(changes)):
                self.refuse(message, self.bill(**changes))
        self.refuse('no compute charge', self.bill(
            micros=0, waste_micros=dict(idle=0, cancelled=0, failed_launches=0)))

    def test_incomplete_synthetic_or_mismatched_runs_write_nothing(self):
        billing = self.bill()
        self.rustc.write_text(f'host: {TARGET}\nrelease: 1.99.0\n')
        self.refuse('differs from the toolchain', billing)
        self.rustc.write_text(f'host: {TARGET}\nrelease: 1.100.1\n')
        self.raw = self.write(evidence='synthetic')
        self.refuse('not measured', self.bill())
        self.raw.write_bytes(self.raw.read_bytes()[:-1])  # The end record was never finished.
        self.refuse('incomplete run', billing)


if __name__ == '__main__':
    unittest.main()
