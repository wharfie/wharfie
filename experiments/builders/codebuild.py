"""Plan the on-demand placement and exercise its protocol without a live AWS port."""

import argparse
import json
import os
from pathlib import Path
import re
import time

from dispatch import CHECK, decode, pack, recording, regular, require, unpack
from serverless.reservations import Reservations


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

    def submit(self, port):
        # Exercise an injected fixture port only. No CLI dispatch, credentials or SDK.
        require(not self.preview_only, 'preview cannot dispatch')
        packet = pack(self.job, self.receipt, self.profile, 'serverless')
        _, content, _, _ = unpack(self.job.parent, packet, self.profile, 'serverless')

        def once(dispatch, digest):
            port.put_once(self.config['bucket'], dispatch + '/input', packet)
            require(time.time() < self.plan['expires'] and not os.path.lexists(self.job / 'cancelled'),
                    'expired or cancelled during staging; reconcile')
            build = port.start_build(**self.parameters(dispatch, digest))['build']
            self.verify(build, dispatch, digest)
            return build['id']

        return self.ledger.submit(self.key, content['request'].encode(), once)

    def verify(self, build, dispatch, digest):
        env = build['environment']
        expected = self.parameters(dispatch, digest)
        values = env['environmentVariables']
        retry = build.get('autoRetryConfig', {})
        debug = build.get('debugSession', {})
        arn = f"arn:aws:codebuild:{self.region}:{self.account}:build/{build['id']}"
        require(build['projectName'] == self.project and build['arn'] == arn
                and build['id'].startswith(self.project + ':') and env['image'] == self.image
                and env['type'] == expected['environmentTypeOverride']
                and env['computeType'] == expected['computeTypeOverride']
                and build['timeoutInMinutes'] == self.seconds // 60
                and build['queuedTimeoutInMinutes'] == 5
                and not env.get('fleet') and not build.get('buildBatchArn')
                and not debug.get('sessionEnabled') and not debug.get('sessionTarget')
                and not any(retry.get(k) for k in ('autoRetryLimit', 'autoRetryNumber',
                                                  'previousAutoRetry', 'nextAutoRetry'))
                and sorted(values, key=lambda v: v['name']) ==
                sorted(expected['environmentVariablesOverride'], key=lambda v: v['name']),
                'unverified CodeBuild identity')

    def recover(self, port, *, cancel=False):
        """Read every page. A partial, missing or ambiguous match cannot release capacity."""
        row = self.ledger.inspect(self.key)
        require(row and row['digest'] == self.receipt['digest'], 'unknown reservation')
        if row['status'] in ('expired', 'stopped'):
            return row
        if cancel:
            # Fence a still-staging submit even if the provider has no visible
            # launch yet. A later inventory pass must honor this intent too.
            (self.job / 'cancelled').touch(mode=0o600, exist_ok=True)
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
        build = found[0]
        current = self.ledger.reconcile(self.key, row['dispatch'], row['digest'], build['id'])
        if build['buildComplete'] is not True or build['buildStatus'] not in (
                'SUCCEEDED', 'FAILED', 'FAULT', 'STOPPED', 'TIMED_OUT'):
            if os.path.lexists(self.job / 'cancelled'):
                port.stop_build(id=build['id'])
            return current
        # Provider status is necessary but not sufficient. The independent
        # cleanup observer must bind evidence to this exact attempt.
        proof = port.inventory(build['arn'], row['dispatch'])
        require(proof == dict(arn=build['arn'], dispatch=row['dispatch'], stopped=True,
                              objects=[], uploads=[], logs=[]) and proof['stopped'] is True,
                'physical stop or private cleanup unconfirmed')
        self.ledger.settle(self.key, build['id'], True)
        return self.ledger.inspect(self.key)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('submission')
    args = parser.parse_args()
    os.umask(0o077)
    controller = CodeBuild(Path.home() / '.wharfie-builder', args.submission, preview_only=True)
    print(json.dumps(controller.preview(), indent=2))
