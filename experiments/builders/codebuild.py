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

from codebuild_port import Port
from codebuild_supervisor import REASONS, RESULT
from dispatch import CHECK, check_receipt, decode, identity, pack, recording, regular, require, unpack
from provision import TEMPLATE, gate
from serverless.reservations import Reservations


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
        self.account, self.region = profile['destination'].split('/')
        self.project = config['project']
        self.seconds = profile['max_seconds']
        require(set(config) - {'seed'} == {'project', 'supervisor', 'bucket', 'slots', 'allowance',
                                'quantum', 'minimum'}
                and ('seed' not in config or re.fullmatch('[0-9a-f]{64}', config['seed']))
                and ('seed' not in self.plan or self.plan['seed'] == config.get('seed'))
                and re.fullmatch('[a-zA-Z0-9][a-zA-Z0-9_-]{1,149}', self.project)
                and re.fullmatch('[a-z0-9][a-z0-9-]{1,61}[a-z0-9]', config['bucket'])
                and re.fullmatch('[0-9a-f]{64}', config['supervisor'])
                and type(self.seconds) is int and 300 <= self.seconds <= 900
                and self.seconds % 60 == 0, 'need fixed CodeBuild policy and whole 5–15 minutes')
        self.image = (f"{self.account}.dkr.ecr.{self.region}.amazonaws.com/"
                      f"wharfie-supervisor@sha256:{config['supervisor']}")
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
        packet = pack(self.job, self.receipt, self.profile, 'serverless')
        _, content, _, _ = unpack(self.job.parent, packet, self.profile, 'serverless')
        if self.ledger.inspect(self.key) is None:
            port.ready()

        def once(dispatch, digest):
            port.put_once(self.config['bucket'], dispatch + '/input', packet)
            try:
                require(time.time() < self.plan['expires'] and not self.withdrawn(),
                        'expired or cancelled during staging; reconcile')
                self.ledger.begin(dispatch)
            except ValueError:
                port.discard(dispatch, ['input'])
                raise
            build = port.start_build(**self.parameters(dispatch, digest))['build']
            self.verify(build, dispatch, digest)
            return build['id']

        return self.ledger.submit(self.key, content['request'].encode(), once)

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
                and build['id'].startswith(self.project + ':') and env['image'] == self.image
                and env['type'] == expected['environmentTypeOverride']
                and env['computeType'] == expected['computeTypeOverride']
                and env['privilegedMode'] is True
                and build['serviceRole'] == f'arn:aws:iam::{self.account}:role/{self.project}-supervisor'
                and source['type'] == 'NO_SOURCE' and source['buildspec'] == spec
                and not build.get('secondarySources')
                and all(build['logs'][k]['status'] == 'DISABLED' for k in ('cloudWatchLogs', 's3Logs'))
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
        reply = decode(data)
        require(set(reply) == {'kind', 'build', 'dispatch', 'stopped', 'reason', 'job'}
                and reply['kind'] == RESULT and reply['build'] == self.arn(row['build'])
                and reply['dispatch'] == row['dispatch'] and type(reply['stopped']) is bool
                and reply['reason'] in REASONS, 'result is not from this build')
        job = reply['job']
        if job is None:
            return reply
        require(job['submission'] == self.key and job['digest'] == row['digest']
                and job['placement'] == 'serverless' and job['deadline'] == self.plan['expires']
                and re.fullmatch('[0-9a-f]{32}', job['attempt'])
                and len(job['diagnostics']) <= MAX_DIAGNOSTICS, 'result is for another attempt')
        source = identity(self.plan, self.key, job['attempt'])['source']
        for event in job['diagnostics']:
            require(all(event[k] == job[k] for k in ('attempt', 'submission', 'digest'))
                    and event['sourceDigest'] == source and len(event['message']) <= 480
                    and event['path'] in self.plan['manifest']['files'], 'stale diagnostic')
        if job['state'] == 'complete' and job['outcome'] in ('success', 'compile-error'):
            check_receipt(self.plan, job)
            require(job['outcome'] == 'success' or job['diagnostics'], 'compile error without a diagnostic')
        else:
            require('check' not in job, 'receipt without a completed check')
        return reply

    def report(self, row, pending=(), provider=None):
        """`status` is the reservation. Only `result.job` can say whether the check passed."""
        data = self.ledger.result(row['dispatch'])
        return dict(row, provider=provider, pending=list(pending),
                    result=self.accept(data, row) if data else None)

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
        row = self.ledger.inspect(self.key)
        require(row and row['digest'] == self.receipt['digest'], 'unknown reservation')
        dispatch = row['dispatch']
        if row['status'] in ('expired', 'stopped'):
            return self.report(row)
        port.owned()
        if cancel:
            # Fence a still-staging submit even if the provider has no visible
            # launch yet. A later inventory pass must honor this intent too.
            (self.job / 'cancelled').touch(mode=0o600, exist_ok=True)
        if row['status'] == 'unknown':
            require(self.withdrawn(), 'launch was not requested; submit may still be staging, or cancel it')
            self.ledger.withdraw(dispatch)
            row = self.ledger.inspect(self.key)
        if row['status'] == 'withdrawn':
            port.discard(dispatch, ['input'])
            pending = self.remaining(port, None, dispatch)
            if not pending:
                self.ledger.release(dispatch)
            return self.report(self.ledger.inspect(self.key), pending)
        if self.withdrawn() and self.ledger.result(dispatch) is None:
            # Even a launch that is not visible yet must find this before it starts work.
            port.cancel(dispatch)
        build = self.find(port, row)
        status = build['buildStatus']
        row = self.ledger.reconcile(self.key, dispatch, row['digest'], build['id'])
        if build['buildComplete'] is not True or status not in TERMINAL:
            if force:
                port.stop_build(id=build['id'])
            return self.report(row, ['build'], status)
        data = self.ledger.result(dispatch)
        if data is None:
            data = port.result(dispatch)
            if data is not None:
                self.accept(data, row)
                self.ledger.result(dispatch, data)
        port.discard(dispatch, ['input', 'cancel'] + (['result'] if data is not None else []))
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
