"""Synthetic only: python3 -I -B -S scripts/test_rwx_cancel.py"""

from collections import UserDict
import contextlib
import copy
import datetime
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import unittest
from unittest import mock


SPEC = importlib.util.spec_from_file_location('rwx_cancel', Path(__file__).with_name('rwx_cancel.py'))
cancel = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(cancel)

BASE, BEFORE, AFTER = 'a' * 40, 'b' * 40, 'c' * 40
OLD, NEW = '1' * 32, '2' * 32
BRANCH = 'dual/488-process-proof'
REPO = {'full_name': 'wharfie/wharfie', 'id': 668704142, 'fork': False, 'default_branch': 'master'}
URL = 'https://github.com/wharfie/wharfie'
RWX = '/runner-temp/rwx'
MUTATION = (RWX, 'runs', 'cancel', OLD)
NOW = datetime.datetime(2027, 1, 1, 19, 44, 30, tzinfo=datetime.timezone.utc).timestamp()
PRIVATE = '::warning::private-fixture'


def gh(path):
    return ('gh', 'api', 'repos/wharfie/wharfie/' + path)


PR = gh('pulls/517')
OPEN = gh(f'pulls?state=open&head=wharfie:{BRANCH}&per_page=2')
REF = gh('git/ref/heads/' + BRANCH)
TIPS = gh(f'commits/{BEFORE}/branches-where-head')
STATUSES = [gh(f'commits/{sha}/statuses?per_page=100') for sha in (BEFORE, AFTER)]
RESULTS = [(RWX, 'results', run, '--json') for run in (OLD, NEW)]


class Supersession(unittest.TestCase):
    def setUp(self):
        self.env = UserDict(dict(
            GITHUB_EVENT_NAME='pull_request_target', GITHUB_RUN_ATTEMPT='1',
            GITHUB_REF='refs/heads/master', GITHUB_BASE_REF='master', GITHUB_SHA=BASE,
            GITHUB_REPOSITORY='wharfie/wharfie', GITHUB_REPOSITORY_ID='668704142',
            TRUSTED_WORKFLOW_SHA=BASE, GITHUB_EVENT_PATH='synthetic', RUNNER_TEMP='/runner-temp',
            RWX_CANCEL_MODE='cancel', RWX_CANCEL_ENABLED='true', GH_TOKEN='fake-gh',
            RWX_ACCESS_TOKEN='fake-rwx', GITHUB_OUTPUT='unused'))
        pr = dict(number=517, state='open', merged=False, merged_at=None, closed_at=None,
                  updated_at='2027-01-01T19:44:08Z', title=PRIVATE,
                  base=dict(repo=REPO, ref='master', sha=BASE),
                  head=dict(repo=REPO, ref=BRANCH, sha=AFTER))
        self.event = dict(action='synchronize', number=517, repository=REPO, pull_request=pr,
                          before=BEFORE, after=AFTER)
        self.responses = {
            PR: copy.deepcopy(pr), OPEN: [dict(number=517)], TIPS: [],
            REF: dict(ref='refs/heads/' + BRANCH, object=dict(type='commit', sha=AFTER)),
        }
        for i, (sha, run, at) in enumerate(((BEFORE, OLD, '19:40:00'), (AFTER, NEW, '19:44:08'))):
            self.responses[STATUSES[i]] = [dict(
                id=i + 10, context='RWX: push.yaml (push)', state='pending',
                creator=dict(login='rwx-integration[bot]', type='Bot', id=141855219),
                description='This run is in progress', created_at=f'2027-01-01T{at}Z',
                target_url=f'https://cloud.rwx.com/wharfie/runs/{run}')]
            self.responses[RESULTS[i]] = dict(
                ID=run, RunID=run, VcsProvider='github', RepositorySlug='wharfie/wharfie',
                RepositoryUrl=URL, Branch=BRANCH, CommitSha=sha, Init={'commit-sha': sha},
                DefinitionPath='.rwx/push.yaml', MergeRequestNumber='517',
                MergeRequestUrl=URL + '/pull/517', Trigger='github.push', Tag=None,
                TargetedTaskKeys=None, StartedAt=f'2027-01-01T{at}.097Z',
                Status=dict(Execution='in_progress', Result='no_result'), Completed=False,
                CompletedAt=None, Tasks=[
                    dict(Key='lint', AttemptCount=1, Status=dict(Execution='finished', Result='succeeded')),
                    dict(Key='test', AttemptCount=1, Status=dict(Execution='running', Result='no_result')),
                    dict(Key='typecheck', AttemptCount=1, Status=dict(Execution='finished', Result='succeeded')),
                ], Private=PRIVATE)

    def invoke(self, changed=None, fail=None, now=NOW):
        self.calls = []

        def reply(argv, **options):
            key = tuple(argv)
            repeated = key in self.calls
            self.calls.append(key)
            if key == fail:
                raise subprocess.TimeoutExpired(argv, 10, output=PRIVATE, stderr=PRIVATE)
            if key == MUTATION:
                return subprocess.CompletedProcess(argv, 0, PRIVATE)
            data = changed[key] if repeated and changed and key in changed else self.responses[key]
            raw = data if isinstance(data, bytes) else json.dumps(data).encode()
            return subprocess.CompletedProcess(argv, 0, raw)

        output = io.StringIO()
        with mock.patch.object(Path, 'read_bytes', return_value=json.dumps(self.event).encode()), \
                mock.patch.object(cancel.time, 'time', return_value=now), \
                mock.patch.object(subprocess, 'run', side_effect=reply) as run, \
                contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            code = cancel.main(self.env)
        for (argv,), opts in run.call_args_list:
            self.assertIn(tuple(argv), [*self.responses, MUTATION])
            token = 'GH_TOKEN' if argv[0] == 'gh' else 'RWX_ACCESS_TOKEN'
            self.assertEqual(set(opts['env']), {'PATH', 'HOME', 'CI', token})
            self.assertEqual(opts['env'][token], self.env[token])
            self.assertFalse(opts.get('shell'))
            self.assertTrue(opts['check'])
            self.assertGreater(opts['timeout'], 0)
            self.assertEqual(opts['stderr'], subprocess.DEVNULL)
            if tuple(argv) == MUTATION:
                self.assertEqual(opts['stdout'], subprocess.DEVNULL)
        for value in (PRIVATE, 'fake-gh', 'fake-rwx', BRANCH):
            self.assertNotIn(value, output.getvalue())
        return code, output.getvalue()

    def refuse(self, **kwargs):
        _, log = self.invoke(**kwargs)
        self.assertNotIn(MUTATION, self.calls)
        self.assertTrue(log.startswith(('skip ', 'error:')), log)

    def test_separate_opt_ins_and_dry_run(self):
        for mode, enabled in (('', ''), ('', 'true'), ('cancel', ''), ('cancel', 'TRUE'), ('on', 'true')):
            self.env.update(RWX_CANCEL_MODE=mode, RWX_CANCEL_ENABLED=enabled)
            self.assertEqual(self.invoke(), (0, 'disabled\n'))
            self.assertFalse(self.calls)
        self.env.update(RWX_CANCEL_MODE='dry-run')
        code, log = self.invoke()
        self.assertEqual(code, 0)
        self.assertIn(f'would-cancel pr=517 before={BEFORE} old={OLD} after={AFTER} new={NEW}', log)
        self.assertEqual(set(self.calls), set(self.responses))

    def test_cancel_only_exact_predecessor_after_rechecking_both_sources(self):
        code, log = self.invoke()
        self.assertEqual(code, 0)
        self.assertIn('request-cancel pr=517', log)
        self.assertEqual(self.calls[-3:], [PR, REF, MUTATION])
        self.assertEqual(self.calls.count(MUTATION), 1)
        for request in [OPEN, PR, REF, *STATUSES, *RESULTS]:
            self.assertEqual(self.calls.count(request), 2)
        self.assertIn(TIPS, self.calls)

    def test_workflow_and_event_identity_before_any_api(self):
        for change in (dict(GITHUB_RUN_ATTEMPT='2'), dict(GITHUB_EVENT_NAME='workflow_dispatch'),
                       dict(GITHUB_REF='refs/tags/master'), dict(TRUSTED_WORKFLOW_SHA=AFTER),
                       dict(GITHUB_REPOSITORY_ID='1'), dict(GITHUB_SHA=AFTER), dict(RWX_ACCESS_TOKEN='')):
            with self.subTest(change=change), mock.patch.dict(self.env, change):
                self.refuse()
                self.assertFalse(self.calls)
        for change in (dict(action='opened'), dict(number=True), dict(number=518),
                       dict(repository=dict(REPO, default_branch='main')), dict(before=AFTER),
                       dict(before='0' * 40), dict(before='a' * 39), dict(after=BASE), dict(after='d' * 40)):
            with self.subTest(change=change), mock.patch.dict(self.event, change):
                self.refuse()
                self.assertFalse(self.calls)
        head = self.event['pull_request']['head']
        for branch in ('master', 'main', 'release/v1', 'gh-readonly-queue/master/pr-1',
                       'refs/tags/x', 'dual/1-a/extra', 'dual/x-name', 'dual/1-a\n' + PRIVATE):
            with self.subTest(branch=branch), mock.patch.dict(head, ref=branch):
                self.refuse()
                self.assertFalse(self.calls)
        with mock.patch.dict(head, repo=dict(REPO, fork=True, id=1)):
            self.refuse()
            self.assertFalse(self.calls)
        self.refuse(now=NOW + 300)
        self.assertFalse(self.calls)

    def test_late_pr_ref_or_status_changes_and_shared_tips(self):
        pr = self.responses[PR]
        for change in (dict(state='closed'), dict(merged=True), dict(number=518),
                       dict(base=dict(pr['base'], ref='main')), dict(head=dict(pr['head'], sha=BEFORE)),
                       dict(head=dict(pr['head'], repo=dict(REPO, id=42))),
                       dict(head=dict(pr['head'], ref='dual/488-sibling'))):
            with self.subTest(change=change):
                self.refuse(changed={PR: dict(pr, **change)})
        self.refuse(changed={REF: dict(self.responses[REF], object=dict(type='commit', sha=BEFORE))})
        for request in STATUSES:
            self.refuse(changed={request: [dict(self.responses[request][0], id=999)]})
        for request in RESULTS:
            self.refuse(changed={request: dict(self.responses[request], Completed=True)})
        self.refuse(changed={OPEN: [dict(number=517), dict(number=518)]})
        self.responses[TIPS] = [{'name': 'main'}]
        self.refuse()

    def test_unique_bot_pending_pair_or_nothing(self):
        for request in STATUSES:
            row, = self.responses[request]
            for change in (dict(state='success'), dict(description=PRIVATE), dict(context='RWX: other'),
                           dict(creator=dict(row['creator'], type='User')),
                           dict(creator=dict(row['creator'], id=1)),
                           dict(creator=dict(row['creator'], login='another[bot]')),
                           dict(target_url=row['target_url'] + '?q=x'), dict(target_url='https://other/' + OLD),
                           dict(target_url='https://cloud.rwx.com/wharfie/runs/' + 'F' * 32)):
                with self.subTest(request=request, change=change), mock.patch.dict(row, change):
                    self.refuse()
            for rows in ([], [row, row], [row, dict(row, context=row['context'].lower(), state='failure')],
                         [row] + [dict(context='other')] * 99):
                with mock.patch.dict(self.responses, {request: rows}):
                    self.refuse()
        old, new = [self.responses[key][0] for key in STATUSES]
        for field in ('target_url', 'id', 'created_at'):
            with mock.patch.dict(new, {field: old[field]}):
                self.refuse()
        with mock.patch.dict(new, created_at='2027-01-01T19:44:07Z'):
            self.refuse()

    def test_reject_bad_evidence_on_either_run(self):
        for request in RESULTS:
            run = self.responses[request]
            task = run['Tasks'][1]
            for change in (dict(Status=None), dict(AttemptCount=2),
                           dict(Status=dict(Execution='running', Result='failed')),
                           dict(Status=dict(Execution='finished', Result='succeeded'))):
                with self.subTest(change=change), mock.patch.dict(task, change):
                    self.refuse()
            for change in (
                    dict(ID='x'), dict(RunID='x'), dict(RepositorySlug='wharfie/other'),
                    dict(RepositoryUrl=URL + '.git'), dict(VcsProvider='other'), dict(Init={}),
                    dict(Branch='dual/488-sibling'), dict(CommitSha=BASE), dict(DefinitionPath='other'),
                    dict(MergeRequestNumber='518'), dict(MergeRequestUrl=URL + '/pull/518'),
                    dict(Trigger='cli'), dict(Tag='v1'), dict(TargetedTaskKeys=['test']),
                    dict(StartedAt='invalid'), dict(StartedAt='2027-01-01T19:44:31Z'),
                    dict(Completed=True), dict(Completed=0), dict(CompletedAt=run['StartedAt']),
                    dict(Status=dict(Execution='in_progress', Result='failed')),
                    dict(Status=dict(Execution='queued', Result='no_result')), dict(Tasks=[]),
                    dict(Tasks=run['Tasks'] * 2), dict(AttemptCount=2),
                    dict(Tasks=[dict(Key='test', AttemptCount=True)]),
                    dict(Tasks=run['Tasks'][1:]), dict(Tasks=run['Tasks'][:-1])):
                with self.subTest(request=request, change=change), mock.patch.dict(run, change):
                    self.refuse()
            for field in ('Tag', 'CompletedAt', 'TargetedTaskKeys'):
                with mock.patch.dict(run):
                    del run[field]
                    self.refuse()
            with mock.patch.dict(self.responses, {request: b'{"ID":1,"ID":2}'}):
                self.assertEqual(self.invoke(), (0, 'skip duplicate-field\n'))
        self.responses[RESULTS[1]]['StartedAt'] = '2027-01-01T19:44:05Z'
        self.refuse()

    def test_read_failure_and_unknown_cancel_outcome_never_retry_or_echo(self):
        for request in [*self.responses, MUTATION]:
            with self.subTest(request=request):
                code, log = self.invoke(fail=request)
                self.assertEqual(code, 1)
                self.assertEqual(self.calls.count(request), 1)
                self.assertEqual(self.calls.count(MUTATION), int(request == MUTATION))
                self.assertNotIn('cancel-command-succeeded', log)


if __name__ == '__main__':
    unittest.main()
