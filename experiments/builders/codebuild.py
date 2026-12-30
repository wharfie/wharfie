"""Preview one on-demand check offline, or drive it through a gated, explicitly named AWS profile."""

import argparse
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import time

from codebuild_port import Port, checksum
from codebuild_supervisor import BUILD_ARN, REASONS, RESULT
from dispatch import (CHECK, MAX_REPLY, check_receipt, decode, encode, identity, pack, recording,
                      regular, require, sha, unpack)
from provision import TEMPLATE, controller_lock, disabled_logs, gate, setup_plan
from serverless.reservations import Reservations
from worker import OUTCOMES


TERMINAL = ('SUCCEEDED', 'FAILED', 'FAULT', 'STOPPED', 'TIMED_OUT')
MAX_DIAGNOSTICS = 24


class CodeBuild:
    """One controller and fixed on-demand project. No automatic retries, including in the SDK."""

    def __init__(self, root, key, *, preview_only=False):
        self.job, self.receipt, self.plan = recording(root, key)
        self.key = key
        self.preview_only = preview_only
        self.profile = profile = decode(regular(root / 'serverless.json', 8192))
        require(self.plan['placement'] == 'serverless' and self.plan['recipe'] == CHECK
                and self.plan['profile'] == profile, 'not a matching serverless check')
        config = self.config = decode(regular(root / 'codebuild.json', 8192))
        setup = setup_plan(profile, config)
        self.setup_digest = sha(encode(setup))
        self.account, self.region = profile['destination'].split('/')
        self.project = config['project']
        self.seconds = profile['max_seconds']
        require('seed' not in self.plan or self.plan['seed'] == config.get('seed'),
                'unregistered dependency seed')
        self.image = setup['supervisor']
        self.ledger = Reservations(':memory:' if preview_only else root / 'codebuild.sqlite',
                                   profile['destination'],
                                   config['slots'], config['allowance'], config['quantum'],
                                   config['minimum'], profile['micros_per_second'],
                                   scope=[profile, config])

    def preview(self):
        packet = pack(self.job, self.receipt, self.profile, 'serverless')
        return dict(kind='wharfie.builder.codebuild-plan.v1', live=False,
                    destination=self.profile['destination'], project=self.project,
                    supervisor=self.image, worker=self.profile['image'],
                    seed=self.plan.get('seed'),
                    compute='on-demand LINUX_CONTAINER, BUILD_GENERAL1_MEDIUM',
                    quotaRequired=self.config['slots'], queueMinutes=5, buildSeconds=self.seconds,
                    quantumSeconds=self.ledger.quantum, minimumSeconds=self.ledger.minimum,
                    maxComputeMicros=self.ledger.charge(self.seconds), allowance=self.ledger.allowance,
                    excludedCosts=['storage', 'transfer', 'requests', 'logs', 'image registry'],
                    inputBytes=len(packet), privateBucket=self.config['bucket'],
                    retention='expire private objects and incomplete uploads after one day',
                    logs='disable build logs; return only bounded diagnostics',
                    network='supervisor only; isolated project has no network or role',
                    requires=['explicit setup and capability decision', 'role isolation proof',
                              'independent stop and cleanup evidence'])

    def parameters(self, dispatch, digest):
        values = dict(WF_DISPATCH=dispatch, WF_REQUEST=digest, WF_BUCKET=self.config['bucket'],
                      WF_WORKER=self.profile['image'])
        if 'seed' in self.plan:
            values['WF_SEED'] = self.plan['seed']
        return dict(projectName=self.project, idempotencyToken=dispatch,
                    queuedTimeoutInMinutesOverride=5, timeoutInMinutesOverride=self.seconds // 60,
                    autoRetryLimitOverride=0, debugSessionEnabled=False, imageOverride=self.image,
                    environmentTypeOverride='LINUX_CONTAINER', computeTypeOverride='BUILD_GENERAL1_MEDIUM',
                    environmentVariablesOverride=[dict(name=k, value=v, type='PLAINTEXT')
                                                  for k, v in values.items()])

    def withdrawn(self):
        return os.path.lexists(self.job / 'cancelled')

    def submit(self, port):
        """Upload and launch at most once. Any uncertain reply is resolved by `recover`, never here."""
        require(not self.preview_only, 'preview cannot dispatch')
        with controller_lock(self.job.parent):
            return self._submit(port)

    def _submit(self, port):
        packet = pack(self.job, self.receipt, self.profile, 'serverless')
        _, content, _, _ = unpack(self.job.parent, packet, self.profile, 'serverless')
        if self.ledger.inspect(self.key) is None:
            port.ready(self.setup_digest)

        def once(dispatch, digest):
            port.put_once(self.config['bucket'], dispatch + '/input', packet)
            require(time.time() < self.plan['expires'] and not self.withdrawn(),
                    'expired or cancelled during staging; reconcile')
            self.ledger.begin(dispatch)
            build = port.start_build(**self.parameters(dispatch, digest))['build']
            self.verify(build, dispatch, digest)
            return build['id']

        return self.ledger.submit(self.key, content['request'].encode(), once, checksum=checksum(packet))

    def arn(self, build):
        return f'arn:aws:codebuild:{self.region}:{self.account}:build/{build}'

    def verify(self, build, dispatch, digest):
        env = build['environment']
        expected = self.parameters(dispatch, digest)
        values = env['environmentVariables']
        retry = build.get('autoRetryConfig', {})
        debug = build.get('debugSession', {})
        source = build['source']
        spec = decode(regular(TEMPLATE, 51200))['Resources']['Project']['Properties']['Source']['BuildSpec']
        require(build['projectName'] == self.project and build['arn'] == self.arn(build['id'])
                and BUILD_ARN.fullmatch(build['arn']) and build['id'].startswith(self.project + ':')
                and env['image'] == self.image
                and env['type'] == expected['environmentTypeOverride']
                and env['computeType'] == expected['computeTypeOverride']
                and env['privilegedMode'] is True
                and env.get('imagePullCredentialsType') == 'SERVICE_ROLE'
                and not any(env.get(k) for k in ('registryCredential', 'certificate', 'dockerServer'))
                and build['serviceRole'] == f'arn:aws:iam::{self.account}:role/{self.project}-supervisor'
                and source['type'] == 'NO_SOURCE' and source['buildspec'] == spec
                and build.get('cache', {}).get('type') == 'NO_CACHE'
                and not build.get('artifacts', {}).get('location')
                and not build.get('vpcConfig', {}).get('vpcId')
                and not any(build.get(k) for k in ('secondarySources', 'secondaryArtifacts',
                                                   'fileSystemLocations'))
                and disabled_logs(build['logs'], self.project, build['id'])
                and build['timeoutInMinutes'] == self.seconds // 60
                and build['queuedTimeoutInMinutes'] == 5
                and not env.get('fleet') and not build.get('buildBatchArn')
                and not debug.get('sessionEnabled') and not debug.get('sessionTarget')
                and not any(retry.get(k) for k in ('autoRetryLimit', 'autoRetryNumber',
                                                  'previousAutoRetry', 'nextAutoRetry'))
                and sorted(values, key=lambda v: v['name']) ==
                sorted(expected['environmentVariablesOverride'], key=lambda v: v['name']),
                'unverified CodeBuild identity')

    def accept(self, data, row):
        """Bind a reply to this build, request and attempt. Refuse it rather than guess an outcome."""
        require(len(data) <= MAX_REPLY, 'oversized result')
        reply = decode(data)
        require(set(reply) == {'kind', 'build', 'dispatch', 'stopped', 'reason', 'job'}
                and reply['kind'] == RESULT and reply['build'] == self.arn(row['build'])
                and reply['dispatch'] == row['dispatch'] and type(reply['stopped']) is bool
                and reply['reason'] in REASONS, 'result is not from this build')
        job = reply['job']
        if job is None:
            require(reply['reason'] in ('result-limit', 'supervisor-error'), 'missing worker result')
            return reply
        state, outcome = job['state'], job['outcome']
        require(set(job) - {'check'} == {'submission', 'digest', 'placement', 'deadline', 'attempt',
                                         'state', 'outcome', 'releases', 'diagnostics'}
                and state in ('queued', 'claimed', 'stopping', 'complete', 'expired', 'cancelled')
                and (outcome in OUTCOMES if state == 'complete' else outcome is None)
                and (reply['reason'] in ('cancelled', 'deadline') if state == 'cancelled'
                     else reply['reason'] is None)
                and type(job['releases']) is int
                and job['releases'] == int(state in ('complete', 'cancelled', 'expired'))
                and job['submission'] == self.key and job['digest'] == row['digest']
                and job['placement'] == 'serverless' and type(job['deadline']) is int
                and job['deadline'] == self.plan['expires']
                and re.fullmatch('[0-9a-f]{32}', job['attempt'])
                and isinstance(job['diagnostics'], list) and len(job['diagnostics']) <= MAX_DIAGNOSTICS,
                'result is for another attempt or has an inconsistent state')
        expected = identity(self.plan, self.key, job['attempt'])
        for event in job['diagnostics']:
            require(set(event) == {'attempt', 'submission', 'digest', 'sourceDigest', 'message',
                                   'path', 'line', 'column', 'code'}
                    and all(event[k] == job[k] for k in ('attempt', 'submission', 'digest'))
                    and all(type(event[k]) is int and event[k] > 0 for k in ('line', 'column'))
                    and (event['code'] is None or isinstance(event['code'], str) and len(event['code']) <= 64)
                    and event['sourceDigest'] == expected['source']
                    and isinstance(event['message'], str) and len(event['message']) <= 480
                    and event['path'] in self.plan['manifest']['files'], 'stale diagnostic')
        if state == 'complete' and outcome in ('success', 'compile-error'):
            check = check_receipt(self.plan, job)
            require(set(check) == set(expected) | {'kind', 'digest', 'seed', 'exit_code', 'fresh',
                                                  'reused_dependency'}, 'unexpected check fields')
            # worker.Evidence emits only error diagnostics, never warnings.
            require(bool(job['diagnostics']) == (outcome == 'compile-error'),
                    'diagnostics disagree with check outcome')
        else:
            require('check' not in job, 'receipt without a completed check')
        return reply

    def report(self, row, pending=(), provider=None):
        """`status` is the reservation. Only `result.job` can say whether the check passed."""
        result = None
        if row['status'] == 'stopped':
            provider = self.ledger.terminal(row['dispatch'])
            result = self.accept(self.ledger.result(row['dispatch']), row)
            if provider != 'SUCCEEDED' and result['job'] and 'check' in result['job']:
                # Preserve the original stop receipt, but never publish a check from a failed build.
                result = dict(result, job=None, reason='supervisor-error')
        return dict(row, provider=provider, pending=list(pending), result=result)

    def find(self, port, row):
        """Read every page. A partial or ambiguous match cannot identify the launch."""
        found = []
        tokens = set()
        args = dict(projectName=self.project)
        while True:
            page = port.list_builds_for_project(**args)
            ids = page['ids']
            if ids:
                response = port.batch_get_builds(ids=ids)
                builds = response['builds']
                require(not response.get('buildsNotFound')
                        and sorted(b['id'] for b in builds) == sorted(ids), 'partial inventory')
                for build in builds:
                    if any(v['name'] == 'WF_DISPATCH' and v['value'] == row['dispatch']
                           for v in build['environment']['environmentVariables']):
                        self.verify(build, row['dispatch'], row['digest'])
                        found.append(build)
            token = page.get('nextToken')
            if not token:
                break
            require(token not in tokens, 'incomplete inventory')
            tokens.add(token)
            args['nextToken'] = token
        require(len(found) == 1, 'missing or ambiguous launch; retain reservation')
        return found[0]

    def remaining(self, port, arn, dispatch):
        left = port.inventory(arn, dispatch)
        require(set(left) == {'arn', 'dispatch', 'objects', 'uploads', 'logs'}
                and (left['arn'], left['dispatch']) == (arn, dispatch), 'inventory is for another build')
        return [kind for kind in ('objects', 'uploads', 'logs') if left[kind] != []]

    def recover(self, port, *, cancel=False, force=False):
        """Inspect, or cancel. Capacity returns only with a stop receipt and confirmed cleanup."""
        require(not self.preview_only and (cancel or not force), 'invalid recovery operation')
        # A stale second inspector must not recreate a cancellation object
        # after the first inspector has observed empty storage and settled.
        with controller_lock(self.job.parent), controller_lock(self.job, exclusive=True):
            return self._recover(port, cancel, force)

    def _recover(self, port, cancel, force):
        row = self.ledger.inspect(self.key)
        require(row and row['digest'] == self.receipt['digest'], 'unknown reservation')
        dispatch = row['dispatch']
        if row['status'] in ('expired', 'stopped'):
            return self.report(row)
        port.owned(self.setup_digest)
        if cancel:
            # Fence a still-staging submit even if the provider has no visible
            # launch yet. A later inventory pass must honor this intent too.
            (self.job / 'cancelled').touch(mode=0o600, exist_ok=True)
        # Legacy unknowns could already have launched. Only the new, atomic
        # upload record proves that a launch must first acquire begin().
        expected = self.ledger.checksum(dispatch)
        if row['status'] == 'unknown' and expected:
            require(self.withdrawn(), 'launch was not requested; submit may still be staging, or cancel it')
            self.ledger.withdraw(dispatch)
            row = self.ledger.inspect(self.key)
        if row['status'] == 'withdrawing':
            # An empty inventory could precede an in-flight PutObject. Observe
            # the exact object once, then remember that across lost deletes.
            if not port.uploaded(dispatch, expected):
                return self.report(row, ['upload confirmation'])
            self.ledger.uploaded(dispatch)
            row = self.ledger.inspect(self.key)
        if row['status'] == 'withdrawn':
            port.discard(dispatch, ['input'])
            pending = self.remaining(port, None, dispatch)
            if not pending:
                self.ledger.release(dispatch)
            return self.report(self.ledger.inspect(self.key), pending)
        terminal = self.ledger.terminal(dispatch)
        if self.withdrawn() and terminal is None:
            # Even a launch that is not visible yet must find this before it starts work.
            port.cancel(dispatch)
        build = self.find(port, row)
        status = build['buildStatus']
        row = self.ledger.reconcile(self.key, dispatch, row['digest'], build['id'])
        if build['buildComplete'] is not True or status not in TERMINAL:
            require(terminal is None, 'terminal build appears active; retain reservation')
            if force:
                port.stop_build(id=build['id'])
            return self.report(row, ['build'], status)
        try:
            self.ledger.terminal(dispatch, status)
            data = self.ledger.result(dispatch)
            if data is None:
                data = port.result(dispatch)
                if data is not None:
                    self.accept(data, row)
                    self.ledger.result(dispatch, data)
        finally:
            # A verified terminal build needs no source, even if its result is unreadable.
            port.discard(dispatch, ['input', 'cancel'])
        if data is not None:
            port.discard(dispatch, ['result'])
        # The provider's terminal status is necessary but not sufficient. The supervisor separately
        # accounts for every container on this build's engine.
        stopped = data is not None and self.accept(data, row)['stopped']
        pending = ([] if stopped else ['stop receipt']) + self.remaining(port, build['arn'], dispatch)
        if not pending:
            self.ledger.settle(self.key, build['id'], True)
        return self.report(self.ledger.inspect(self.key), pending, status)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('submission')
    parser.add_argument('--live', choices=('submit', 'inspect', 'cancel'),
                        help='act on AWS; the default is an offline preview')
    parser.add_argument('--profile', help='AWS CLI profile; required with --live')
    parser.add_argument('--force', action='store_true',
                        help='with cancel, also stop the build; without a receipt its slot stays held')
    args = parser.parse_args()
    root = Path.home() / '.wharfie-builder'
    if args.live is None:
        require(not args.profile and not args.force, 'preview takes no provider options')
        print(json.dumps(CodeBuild(root, args.submission, preview_only=True).preview(), indent=2))
        return 0
    gate()
    require(args.profile, 'live operations require --profile')
    require(not args.force or args.live == 'cancel', 'only cancel can force a stop')
    port = Port(root, profile=args.profile)
    controller = CodeBuild(root, args.submission)
    if args.live == 'submit':
        result = controller.report(controller.submit(port))
    else:
        result = controller.recover(port, cancel=args.live == 'cancel', force=args.force)
    print(json.dumps(result, indent=2))
    return 0 if result['status'] in ('stopped', 'expired') else 3


if __name__ == '__main__':
    os.umask(0o077)
    try:
        sys.exit(main())
    except (OSError, ValueError, TypeError, KeyError, sqlite3.Error, subprocess.SubprocessError) as exc:
        sys.exit(f'refused or unresolved: {str(exc)[:480]}')
