"""One exact RWX push supersession, run only by the trusted master workflow."""

from collections.abc import Mapping
import datetime
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time


REPO = 'wharfie/wharfie'
REPO_ID = 668704142
URL = 'https://github.com/' + REPO
CONTEXT = 'RWX: push.yaml (push)'


class Skip(Exception):
    """Only fixed reason codes may reach the audit log."""


def require(condition, reason):
    if not condition:
        raise Skip(reason)


def matches(obj, **fields):
    # In particular, missing is not null, and True is not attempt 1.
    return isinstance(obj, Mapping) and all(
        key in obj and type(obj[key]) is type(value) and obj[key] == value
        for key, value in fields.items())


def decode(raw):
    def unique(pairs):
        obj = dict(pairs)
        require(len(obj) == len(pairs), 'duplicate-field')
        return obj
    return json.loads(raw, object_pairs_hook=unique)


def instant(value):
    require(re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}'
                         r'(?:\.[0-9]{1,6})?Z', value), 'time')
    return datetime.datetime.fromisoformat(value[:-1] + '+00:00').timestamp()


def check_pr(pr, number, base, branch, after):
    require(matches(pr, number=number, state='open', merged=False, closed_at=None, merged_at=None)
            and matches(pr['base'], ref='master', sha=base)
            and matches(pr['head'], ref=branch, sha=after)
            and all(matches(pr[side]['repo'], id=REPO_ID, full_name=REPO, fork=False)
                    for side in ('base', 'head')), 'pr')


def target(env):
    base = env['GITHUB_SHA']
    require(matches(env, GITHUB_EVENT_NAME='pull_request_target', GITHUB_RUN_ATTEMPT='1',
                    GITHUB_REPOSITORY=REPO, GITHUB_REPOSITORY_ID=str(REPO_ID),
                    GITHUB_REF='refs/heads/master', GITHUB_BASE_REF='master',
                    TRUSTED_WORKFLOW_SHA=base), 'workflow')
    event = decode(Path(env['GITHUB_EVENT_PATH']).read_bytes())
    require(event['action'] == 'synchronize' and matches(
        event['repository'], id=REPO_ID, full_name=REPO, default_branch='master', fork=False), 'event')
    number, pr = event['number'], event['pull_request']
    before, after = event['before'], event['after']
    branch = pr['head']['ref']
    require(type(number) is int and number > 0 and
            re.fullmatch(r'dual/[0-9]+-[a-z0-9]+(?:-[a-z0-9]+)*', branch), 'head')
    require(all(re.fullmatch('[0-9a-f]{40}', sha) and sha != '0' * 40
                for sha in (base, before, after)) and len({base, before, after}) == 3, 'sha')
    check_pr(pr, number, base, branch, after)
    return number, base, branch, before, after, instant(pr['updated_at'])


def status(rows):
    # Read history, not the combined/latest view. Never infer uniqueness past a page.
    require(isinstance(rows, list) and len(rows) < 100, 'status-page')
    candidates = [s for s in rows if s['context'].strip().casefold().startswith('rwx:')]
    require(len(candidates) == 1, 'status-count')
    row = candidates[0]
    require(matches(row, context=CONTEXT, state='pending', description='This run is in progress')
            and matches(row['creator'], login='rwx-integration[bot]', type='Bot', id=141855219)
            and type(row['id']) is int and row['id'] > 0, 'status')
    match = re.fullmatch(r'https://cloud\.rwx\.com/wharfie/runs/([0-9a-f]{32})', row['target_url'])
    require(match, 'run-url')
    return match[1], instant(row['created_at']), row['id']


def started(run, run_id, sha, branch, number):
    require(matches(run, ID=run_id, RunID=run_id, VcsProvider='github', RepositorySlug=REPO,
                    RepositoryUrl=URL, Branch=branch, CommitSha=sha, Init={'commit-sha': sha},
                    DefinitionPath='.rwx/push.yaml', MergeRequestNumber=str(number),
                    MergeRequestUrl=f'{URL}/pull/{number}', Trigger='github.push',
                    Tag=None, TargetedTaskKeys=None, Completed=False, CompletedAt=None)
            and matches(run['Status'], Execution='in_progress', Result='no_result'), 'run')
    for field in ('AttemptCount', 'RunAttempt', 'Attempt'):
        if field in run:
            require(matches(run, **{field: 1}), 'run-attempt')
    tasks = run['Tasks']
    require(isinstance(tasks, list) and tasks, 'tasks')
    active = set()
    keys = set()
    for task in tasks:
        key = task['Key']
        require(isinstance(key, str) and key.strip() and key not in keys
                and matches(task, AttemptCount=1), 'task-attempt')
        # The pinned CLI uses different execution values for runs and tasks.
        if matches(task.get('Status'), Execution='running', Result='no_result'):
            active.add(key)
        else:
            require(matches(task.get('Status'), Execution='finished', Result='succeeded'), 'task-status')
        keys.add(key)
    require({'lint', 'typecheck', 'test'} <= keys and 'test' in active, 'tasks')
    return instant(run['StartedAt'])


def decide(env, home, mode):
    number, base, branch, before, after, updated = target(env)
    require(0 <= time.time() - updated <= 300, 'stale')
    if not env.get('GH_TOKEN') or not env.get('RWX_ACCESS_TOKEN'):
        raise ValueError()

    def command(argv, credential, read=True):
        # No inherited event, runner command files, other token or repository config.
        child = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': home, 'CI': 'true',
                 credential: env[credential]}
        result = subprocess.run(argv, cwd=home, env=child, timeout=10, check=True,
                                stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                stdout=subprocess.PIPE if read else subprocess.DEVNULL)
        if read:
            return decode(result.stdout)

    def github(path):
        return command(['gh', 'api', f'repos/{REPO}/{path}'], 'GH_TOKEN')

    def live():
        pulls = github(f'pulls?state=open&head=wharfie:{branch}&per_page=2')
        require(isinstance(pulls, list) and len(pulls) == 1
                and matches(pulls[0], number=number), 'shared-branch')
        check_pr(github(f'pulls/{number}'), number, base, branch, after)
        ref = github(f'git/ref/heads/{branch}')
        require(matches(ref, ref=f'refs/heads/{branch}')
                and matches(ref['object'], type='commit', sha=after), 'branch')

    def pending(sha):
        return status(github(f'commits/{sha}/statuses?per_page=100'))

    rwx = str(Path(env['RUNNER_TEMP']) / 'rwx')

    def verify(run_id, sha):
        data = command([rwx, 'results', run_id, '--json'], 'RWX_ACCESS_TOKEN')
        return started(data, run_id, sha, branch, number)

    live()
    old, new = pending(before), pending(after)
    old_id, old_at, old_status = old
    new_id, new_at, new_status = new
    require(old_id != new_id and old_status != new_status
            and old_at < updated <= new_at, 'status-order')
    first, second = verify(old_id, before), verify(new_id, after)
    require(first < updated <= second and abs(old_at - first) <= 60
            and abs(new_at - second) <= 60, 'run-order')

    # Status contexts belong to a SHA, not a PR. Protect other live branch tips.
    require(github(f'commits/{before}/branches-where-head') == [], 'shared-head')
    require(verify(old_id, before) == first and verify(new_id, after) == second, 'run-changed')
    require(pending(before) == old and pending(after) == new, 'status-changed')
    live()
    now = time.time()
    require(max(new_at, second) <= now <= updated + 300, 'stale')
    audit = f'pr={number} before={before} old={old_id} after={after} new={new_id}'
    if mode != 'cancel':
        print('would-cancel', audit)
        return
    print('request-cancel', audit, flush=True)
    command([rwx, 'runs', 'cancel', old_id], 'RWX_ACCESS_TOKEN', read=False)
    print('cancel-command-succeeded')


def main(env):
    mode = env.get('RWX_CANCEL_MODE')
    if mode != 'dry-run' and not (mode == 'cancel' and env.get('RWX_CANCEL_ENABLED') == 'true'):
        print('disabled')
        return 0
    try:
        with tempfile.TemporaryDirectory() as home:
            decide(env, home, mode)
    except Skip as skip:
        print('skip', skip)
    except Exception:
        # Even exception text or the CLI's diagnostics can contain private data.
        print('error: check evidence manually; do not retry cancellation')
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main(os.environ))
