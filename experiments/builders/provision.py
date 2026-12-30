"""Preview, create, inspect and remove one disposable CodeBuild proof. Never launches a build."""

import argparse
from contextlib import closing, contextmanager
import fcntl
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import time
import uuid

from dispatch import TARGET, decode, encode, private, regular, require, sha
from serverless.reservations import Reservations


REPOSITORY = Path(__file__).resolve().parents[2]
TEMPLATE = Path(__file__).resolve().parent / 'serverless/template.json'
TAG = 'wharfie:setup'
MAX_PAGES = 200
# ROADMAP.md#not-now: a reviewed commit must name both records (repository paths)
# before any provider call is possible. There is deliberately no flag or variable.
GATE = dict(two_provider_proof=None, capability_decision=None)
BLOCKERS = [
    'passing two-provider proof and explicit capability decision (ROADMAP.md#not-now)',
    'a supervisor image built from serverless/Supervisorfile, reviewed and pushed by digest',
    'live proof that the nested worker cannot reach the role or network',
    'live proof of the submission port, result permission, stop receipt and cleanup',
    'a decision on what settles a build without a stop receipt, or an upload or launch that AWS refused',
]


class ProviderError(ValueError):
    def __init__(self, code, message):
        super().__init__(f'{code}: provider result unverified; run inventory')
        self.code, self.message = code, message


@contextmanager
def controller_lock(directory, *, exclusive=False):
    """One private controller. Never race teardown with a new reservation."""
    fd = os.open(private(directory), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        mode = fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH
        try:
            fcntl.flock(fd, mode | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError('controller busy; retry after the current operation') from None
        yield
    finally:
        os.close(fd)


def gate():
    records = [GATE['two_provider_proof'], GATE['capability_decision']]
    require(all(type(r) is str and (REPOSITORY / r).is_file() for r in records)
            and records[0] != records[1],
            'live operations are disabled by ROADMAP.md#not-now: need the passing '
            'two-provider proof and an explicit capability decision')


class Aws:
    """The operator's AWS CLI v2 with one profile and region, a single attempt and no paging."""

    def __init__(self, profile, region):
        gate()
        require(profile and re.fullmatch('[A-Za-z0-9_][A-Za-z0-9_.@-]{0,127}', profile),
                'name an AWS profile explicitly')
        self.options = ['--profile', profile, '--region', region, '--output', 'json',
                        '--no-paginate', '--no-cli-pager', '--no-cli-auto-prompt',
                        '--cli-connect-timeout', '10', '--cli-read-timeout', '30']
        # No ambient credentials, endpoint, region or retry policy.
        self.env = {k: v for k, v in os.environ.items() if not k.startswith('AWS_')}
        self.env.update(AWS_MAX_ATTEMPTS='1', AWS_IGNORE_CONFIGURED_ENDPOINT_URLS='true')

    def __call__(self, service, operation, *, body=None, outfile=None, **params):
        """Object bytes travel by private file, never as an argument another process could list."""
        command = ['aws', service, operation, *self.options]
        if params:
            command += ['--cli-input-json', encode(params).decode()]
        if body is not None:
            command += ['--body', str(body)]
        if outfile is not None:
            command.append(str(outfile))
        try:
            reply = subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True,
                                   text=True, timeout=60, env=self.env)
        except subprocess.TimeoutExpired:
            raise ProviderError('Timeout', '') from None
        if reply.returncode:
            error = re.search(r'An error occurred \(([^)]+)\) when calling the \w+ operation'
                              r'(?: \([^)]*\))?: ([^\n]*)', reply.stderr)
            raise ProviderError(*(error.groups() if error else
                                  ('Unknown', 'provider result unverified; run inventory')))
        return decode(reply.stdout.strip() or '{}')


def configured(root):
    """Use the submission controller's own files, so both sides name the same project."""
    private(root)
    profile = decode(regular(root / 'serverless.json', 8192))
    config = decode(regular(root / 'codebuild.json', 8192))
    return setup_plan(profile, config)


def setup_plan(profile, config):
    """Validate and bind the exact configuration snapshot used by a caller."""
    seconds = profile['max_seconds']
    require(set(profile) == {'destination', 'image', 'target', 'max_seconds', 'max_bytes',
                             'micros_per_second'}
            and re.fullmatch('[0-9]{12}/[a-z]{2}-(?:[a-z]+-)+[0-9]+', profile['destination'])
            and type(profile['micros_per_second']) is int and profile['micros_per_second'] < 2**32
            and set(config) - {'seed'} == {'project', 'supervisor', 'bucket', 'slots', 'allowance',
                                           'quantum', 'minimum'}
            and re.fullmatch('wharfie-[a-z0-9][a-z0-9-]{0,30}', config['project'])
            and re.fullmatch('[a-z0-9][a-z0-9-]{1,61}[a-z0-9]', config['bucket'])
            and re.fullmatch('[0-9a-f]{64}', config['supervisor'])
            and re.fullmatch('[0-9a-f]{64}', profile['image'])
            and ('seed' not in config or re.fullmatch('[0-9a-f]{64}', config['seed']))
            and profile['target'] == TARGET and type(profile['max_bytes']) is int
            and 0 < profile['max_bytes'] <= 16 * 1024 * 1024
            and type(config['slots']) is int and 1 <= config['slots'] <= 2
            and type(seconds) is int and 300 <= seconds <= 900 and seconds % 60 == 0,
            'need a wharfie- project, pinned images, 1-2 slots and whole 5-15 minutes')
    limits = Reservations(':memory:', profile['destination'], config['slots'], config['allowance'],
                          config['quantum'], config['minimum'], profile['micros_per_second'])
    with closing(limits.db):
        charge = limits.charge(seconds)
        require(charge <= limits.allowance, 'allowance cannot fund a single check')
    account, region = profile['destination'].split('/')
    require(not region.startswith(('cn-', 'us-gov-', 'us-iso')), 'unsupported AWS partition')
    return dict(kind='wharfie.builder.codebuild-setup.v1', destination=profile['destination'],
                 project=config['project'], role=config['project'] + '-supervisor',
                 bucket=config['bucket'], worker=profile['image'],
                 seed=config.get('seed'), target=profile['target'], maxBytes=profile['max_bytes'],
                 microsPerSecond=limits.rate, minimumSeconds=limits.minimum, quantumSeconds=limits.quantum,
                supervisor=f"{account}.dkr.ecr.{region}.amazonaws.com/"
                           f"wharfie-supervisor@sha256:{config['supervisor']}",
                maxBuildMicros=charge, submissionAllowanceMicros=config['allowance'],
                parameters=dict(ProjectName=config['project'], BucketName=config['bucket'],
                                SupervisorDigest=config['supervisor'],
                                MaxBuilds=str(config['slots']), TimeoutMinutes=str(seconds // 60)),
                template=decode(regular(TEMPLATE, 51200)))


def disabled_logs(logs, project, build_id=None):
    """The only stream inventory we can verify is the default project group and build ID prefix."""
    cloud = logs.get('cloudWatchLogs', {})
    storage = logs.get('s3Logs', {})
    group = '/aws/codebuild/' + project
    stream = logs.get('streamName')
    return (cloud.get('status') == storage.get('status') == 'DISABLED'
            and not storage.get('location') and not logs.get('s3LogsArn')
            and not cloud.get('streamName')
            and all(not item.get('groupName') or item['groupName'] == group for item in (logs, cloud))
            and (not stream or (build_id is not None and stream.startswith(build_id.rpartition(':')[2]))))


class Setup:
    """One recorded stack. Only its exact ID is ever deleted; names alone prove nothing."""

    def __init__(self, root, port=None, *, profile=None):
        self.root, self.port = root, port
        self.plan = configured(root)
        self.digest = sha(encode(self.plan))
        self.account, self.region = self.plan['destination'].split('/')
        if profile is not None:
            self.port = Aws(profile, self.region)
        if self.port is None:
            return
        self.db = sqlite3.connect(root / 'provision.sqlite')
        self.db.row_factory = sqlite3.Row
        with self.db:
            self.db.execute('''CREATE TABLE IF NOT EXISTS setups (
                project TEXT PRIMARY KEY, plan TEXT NOT NULL, digest TEXT NOT NULL,
                token TEXT UNIQUE NOT NULL, created REAL NOT NULL, stack TEXT UNIQUE,
                state TEXT NOT NULL, builds TEXT NOT NULL)''')

    def preview(self):
        plan = {k: v for k, v in self.plan.items() if k != 'template'}
        return dict(plan, digest=self.digest, live=False, launches=0, idleFleet=0,
                    template=dict(path=str(TEMPLATE.relative_to(REPOSITORY)),
                                  sha256=sha(encode(self.plan['template']))),
                    resources=[r['Type'] for r in self.plan['template']['Resources'].values()],
                    compute='on-demand BUILD_GENERAL1_MEDIUM; privileged supervisor for nested Docker',
                    retention='inputs and results expire after one day; S3 removes them asynchronously',
                    excludedCosts=['storage', 'transfer', 'requests', 'image registry'],
                    blockers=BLOCKERS)

    def record(self):
        row = self.db.execute('SELECT * FROM setups WHERE project=?',
                              (self.plan['project'],)).fetchone()
        if not row:
            return None
        plan = decode(row['plan'])
        require(sha(row['plan'].encode()) == row['digest']
                and plan['destination'] == self.plan['destination'], 'record is for another destination')
        # Later configuration or template edits must not redirect inventory or teardown.
        self.plan, self.digest = plan, row['digest']
        return dict(row)

    def identity(self):
        caller = self.port('sts', 'get-caller-identity')
        require(caller['Account'] == self.account and caller['Arn'].startswith('arn:aws:'),
                'wrong AWS account or partition')

    def describe(self, name):
        try:
            stacks = self.port('cloudformation', 'describe-stacks', StackName=name)['Stacks']
        except ProviderError as error:
            if (error.code == 'ValidationError'
                    and f'Stack with id {name} does not exist' in error.message):
                return None
            raise
        require(len(stacks) == 1, 'ambiguous stack')
        return stacks[0]

    def bind(self, token, stack):
        prefix = f"arn:aws:cloudformation:{self.region}:{self.account}:stack/{self.plan['project']}/"
        require(isinstance(stack, str) and stack.startswith(prefix)
                and re.fullmatch('[0-9a-f-]{36}', stack[len(prefix):]), 'unexpected stack identity')
        with self.db:
            require(self.db.execute('''UPDATE setups SET stack=? WHERE token=?
                                       AND (stack IS NULL OR stack=?)''',
                                    (stack, token, stack)).rowcount == 1, 'another stack is recorded')

    def stack(self):
        """Read the recorded stack, or adopt one by this setup's random token after a lost reply."""
        row = self.record()
        found = self.describe(row['stack'] or self.plan['project'])
        if found:
            tags = {t['Key']: t['Value'] for t in found.get('Tags', [])}
            require(tags.get(TAG) == row['token'], 'stack is not owned by this setup')
            self.bind(row['token'], found['StackId'])
        return found

    def verify_stack(self, stack, live):
        """Names can be reused. Check both the original template and live ownership."""
        require('LastUpdatedTime' not in stack and self.plan['parameters'] == {
            p['ParameterKey']: p['ParameterValue'] for p in stack['Parameters']}, 'stack was changed')
        stack_id = stack['StackId']
        body = self.port('cloudformation', 'get-template', StackName=stack_id,
                         TemplateStage='Original')['TemplateBody']
        require((decode(body) if isinstance(body, str) else body) == self.plan['template'],
                'stack template differs')
        tags = []
        if live['project'] is not None:
            tags.append(live['project'].get('tags', []))
        if live['role'] is not None:
            tags.append(live['role']['Role'].get('Tags', []))
        if live['bucket'] is not None:
            tags.append(self.port('s3api', 'get-bucket-tagging', Bucket=self.plan['bucket'],
                                  ExpectedBucketOwner=self.account)['TagSet'])
        for items in tags:
            require([t.get('Value', t.get('value')) for t in items
                     if t.get('Key', t.get('key')) == 'wharfie:stack-id'] == [stack_id],
                    'resource ownership unverified')

    def optional(self, absent, service, operation, **params):
        try:
            return self.port(service, operation, **params)
        except ProviderError as error:
            if error.code == absent:
                return None
            raise

    def resources(self):
        """Read each service directly; CloudFormation's own account is not cleanup evidence."""
        name = self.plan['project']
        reply = self.port('codebuild', 'batch-get-projects', names=[name])
        projects = reply.get('projects', [])
        require([p['name'] for p in projects] + reply.get('projectsNotFound', []) == [name],
                'ambiguous project inventory')
        return dict(project=projects[0] if projects else None,
                    role=self.optional('NoSuchEntity', 'iam', 'get-role', RoleName=self.plan['role']),
                    bucket=self.optional('404', 's3api', 'head-bucket', Bucket=self.plan['bucket'],
                                         ExpectedBucketOwner=self.account))

    def build_pages(self):
        """Read every page account-wide: builds can outlive their deleted project."""
        seen, args = set(), {}
        for _ in range(MAX_PAGES):
            page = self.port('codebuild', 'list-builds', **args)
            yield [i for i in page['ids'] if i.startswith(self.plan['project'] + ':')]
            token = page.get('nextToken')
            if not token:
                return
            require(token not in seen, 'incomplete build inventory')
            seen.add(token)
            args = dict(nextToken=token)
        raise ValueError('incomplete build inventory')

    def remember(self, ids):
        """A later failed batch or page cannot undo sighting a build."""
        require(all(i.startswith(self.plan['project'] + ':') for i in ids), 'wrong project inventory')
        with self.db:
            self.db.execute('BEGIN IMMEDIATE')
            row = self.record()
            known = set(decode(row['builds']))
            if not known.issuperset(ids):
                known.update(ids)
                self.db.execute('UPDATE setups SET builds=? WHERE token=?',
                                (encode(sorted(known)).decode(), row['token']))
        return known

    def builds(self):
        found = {}
        for ids in self.build_pages():
            if not ids:
                continue
            self.remember(ids)
            reply = self.port('codebuild', 'batch-get-builds', ids=ids)
            require(not reply.get('buildsNotFound')
                    and sorted(b['id'] for b in reply['builds']) == sorted(ids),
                    'partial build inventory')
            for build in reply['builds']:
                key = build['id']
                require(key not in found and build['projectName'] == self.plan['project']
                        and build['arn'] == f'arn:aws:codebuild:{self.region}:{self.account}:build/{key}',
                        'ambiguous build identity')
                found[key] = build['buildComplete'] is True and build['buildStatus'] in (
                    'SUCCEEDED', 'FAILED', 'FAULT', 'STOPPED', 'TIMED_OUT')
        # The submission ledger can know a build before any account-wide list includes it.
        reserved = [build for _, _, build in self.reservations()
                    if build and build.startswith(self.plan['project'] + ':')]
        require(self.remember(reserved) <= found.keys(), 'incomplete build inventory')
        return found

    def stored(self):
        args = dict(Bucket=self.plan['bucket'], ExpectedBucketOwner=self.account)
        objects = self.port('s3api', 'list-object-versions', **args)
        uploads = self.port('s3api', 'list-multipart-uploads', **args)
        require(all(p.get('IsTruncated') is False for p in (objects, uploads)),
                'incomplete storage inventory')
        kinds = dict(objects=(objects, ('Versions', 'DeleteMarkers')), uploads=(uploads, ('Uploads',)))
        return [kind for kind, (page, keys) in kinds.items() if any(page.get(k) for k in keys)]

    def reservations(self):
        path = self.root / 'codebuild.sqlite'
        try:
            path.lstat()
        except FileNotFoundError:
            return []
        with closing(sqlite3.connect(path.absolute().as_uri() + '?mode=ro', uri=True)) as db:
            return db.execute('SELECT submission, status, build FROM jobs').fetchall()

    def unsettled(self):
        """Recovery needs the project to exist, so look for reservations it still holds."""
        return [key for key, status, _ in self.reservations() if status not in ('stopped', 'expired')]

    def conforms(self, project):
        env = project.get('environment', {})
        logs = project.get('logsConfig', {})
        limits = self.plan['parameters']
        properties = self.plan['template']['Resources']['Project']['Properties']
        observed = [project.get('serviceRole'), project.get('timeoutInMinutes'),
                    project.get('queuedTimeoutInMinutes'), project.get('concurrentBuildLimit'),
                    env.get('image'), env.get('type'), env.get('computeType'),
                    env.get('imagePullCredentialsType'), env.get('privilegedMode'),
                    project.get('source', {}).get('type'), project.get('source', {}).get('buildspec'),
                    project.get('artifacts', {}).get('type')]
        return (observed == [f"arn:aws:iam::{self.account}:role/{self.plan['role']}",
                             int(limits['TimeoutMinutes']), 5, int(limits['MaxBuilds']),
                             self.plan['supervisor'], 'LINUX_CONTAINER', 'BUILD_GENERAL1_MEDIUM',
                             'SERVICE_ROLE', True, 'NO_SOURCE', properties['Source']['BuildSpec'],
                             'NO_ARTIFACTS']
                and disabled_logs(logs, self.plan['project'])
                and project.get('cache', {}).get('type') == 'NO_CACHE'
                and project.get('projectVisibility') == 'PRIVATE'
                and not project.get('vpcConfig', {}).get('vpcId')
                and not any(env.get(k) for k in ('fleet', 'environmentVariables', 'registryCredential',
                                                 'certificate', 'dockerServer'))
                and not any(project.get(k) for k in ('webhook', 'autoRetryLimit', 'buildBatchConfig',
                                                     'secondarySources', 'secondaryArtifacts',
                                                     'fileSystemLocations')))

    def render(self, value):
        """Resolve the few substitutions that the template's role uses."""
        names = {'Bucket': self.plan['bucket'], 'ProjectName': self.plan['project'],
                 'AWS::Region': self.region, 'AWS::AccountId': self.account}
        if isinstance(value, list):
            return [self.render(v) for v in value]
        if not isinstance(value, dict):
            return value
        if set(value) == {'Ref'}:
            return names.get(value['Ref'], value)
        if set(value) == {'Fn::Sub'}:
            return re.sub(r'\$\{([^}]+)\}', lambda m: names[m[1]], value['Fn::Sub'])
        return {k: self.render(v) for k, v in value.items()}

    def retained(self):
        """Private objects must still expire, and a delete must not leave an older version."""
        bucket = dict(Bucket=self.plan['bucket'], ExpectedBucketOwner=self.account)
        reply = self.optional('NoSuchLifecycleConfiguration', 's3api',
                              'get-bucket-lifecycle-configuration', **bucket)
        rules = (reply or {}).get('Rules', [])
        return (len(rules) == 1 and rules[0]['Status'] == 'Enabled'
                and rules[0].get('Expiration') == dict(Days=1)
                and rules[0].get('AbortIncompleteMultipartUpload') == dict(DaysAfterInitiation=1)
                and not rules[0].get('Prefix') and rules[0].get('Filter', {}) in ({}, dict(Prefix=''))
                and not self.port('s3api', 'get-bucket-versioning', **bucket).get('Status'))

    def problems(self, stack, live):
        found = [name + ' is absent' for name, value in live.items() if value is None]
        if not stack or stack['StackStatus'] != 'CREATE_COMPLETE':
            found.append('stack is not complete')
        else:
            self.verify_stack(stack, live)
        if live['project'] is not None and not self.conforms(live['project']):
            found.append('project configuration differs')
        if live['role'] is not None:
            role = dict(RoleName=self.plan['role'])
            inline = self.port('iam', 'list-role-policies', **role)
            attached = self.port('iam', 'list-attached-role-policies', **role)
            if (inline['PolicyNames'] != ['supervisor'] or attached['AttachedPolicies']
                    or inline.get('IsTruncated') or attached.get('IsTruncated')):
                found.append('role policies differ')
            else:
                wanted = self.render(self.plan['template']['Resources']['Role']['Properties'])
                policy = self.port('iam', 'get-role-policy', PolicyName='supervisor', **role)
                if (policy['PolicyDocument'] != wanted['Policies'][0]['PolicyDocument']
                        or live['role'].get('Role', {}).get('AssumeRolePolicyDocument')
                        != wanted['AssumeRolePolicyDocument']):
                    found.append('role permissions differ')
        if live['bucket'] is not None and not self.retained():
            found.append('bucket retention differs')
        return found

    def inventory(self):
        require(self.record(), 'no setup is recorded for this project')
        self.identity()
        stack = self.stack()
        live = self.resources()
        builds = self.builds()
        problems = self.problems(stack, live)
        stored = self.stored() if live['bucket'] is not None else []
        row = self.record()
        if row['state'] == 'closed':
            require(stack and stack['StackStatus'] == 'DELETE_COMPLETE'
                    and all(v is None for v in live.values()) and all(builds.values())
                    and not self.unsettled(), 'cleanup no longer confirmed')
            problems = []
        return dict(kind='wharfie.builder.codebuild-inventory.v1', project=self.plan['project'],
                    destination=self.plan['destination'], digest=self.digest, state=row['state'],
                    ready=row['state'] == 'requested' and not problems, problems=problems,
                    stack=row['stack'], stackStatus=stack['StackStatus'] if stack else 'not visible',
                    resources={k: 'absent' if v is None else 'present' for k, v in live.items()},
                    stored=stored, activeBuilds=sorted(k for k, done in builds.items() if not done),
                    recordedBuilds=decode(row['builds']))

    def setup(self, approved):
        """Request the stack at most once. Every replay is an inventory."""
        row = self.record()
        require(approved == self.digest, 'approve the exact digest from preview')
        require(row is None or row['state'] == 'requested', 'retired project; choose a new name')
        self.identity()
        if row is None:
            name = self.plan['project']
            require(self.describe(name) is None
                    and all(v is None for v in self.resources().values()),
                    'a stack or resource name is already in use; nothing was created')
            require(not any(self.build_pages()), 'project name has prior builds; choose a new name')
            image = 'sha256:' + self.plan['parameters']['SupervisorDigest']
            images = self.port('ecr', 'describe-images', registryId=self.account,
                               repositoryName='wharfie-supervisor', imageIds=[dict(imageDigest=image)])
            require([i['imageDigest'] for i in images['imageDetails']] == [image],
                    'supervisor image is missing')
            token = uuid.uuid4().hex
            with self.db:
                self.db.execute("INSERT INTO setups VALUES(?,?,?,?,?,NULL,'requested','[]')",
                                (name, encode(self.plan).decode(), self.digest, token, time.time()))
            reply = self.port('cloudformation', 'create-stack', StackName=name,
                              TemplateBody=encode(self.plan['template']).decode(),
                              Parameters=[dict(ParameterKey=k, ParameterValue=v)
                                          for k, v in self.plan['parameters'].items()],
                              Capabilities=['CAPABILITY_NAMED_IAM'], OnFailure='DO_NOTHING',
                              TimeoutInMinutes=15, ClientRequestToken=token,
                              Tags=[dict(Key=TAG, Value=token)])
            self.bind(token, reply['StackId'])
        return self.inventory()

    def teardown(self, approved):
        """Delete one idle, empty stack by ID. Close only on separate evidence of absence."""
        with controller_lock(self.root, exclusive=True):
            return self._teardown(approved)

    def _teardown(self, approved):
        row = self.record()
        require(row, 'no setup is recorded for this project')
        require(approved == self.digest, 'approve the recorded digest from inventory')
        if row['state'] == 'closed':
            return self.inventory()
        self.identity()
        stack = self.stack()
        require(not self.unsettled(), 'reservations are unsettled; recover them while the project exists')
        status = stack['StackStatus'] if stack else None
        if status not in (None, 'DELETE_IN_PROGRESS', 'DELETE_COMPLETE'):
            require(status in ('CREATE_COMPLETE', 'CREATE_FAILED', 'DELETE_FAILED'),
                    'stack is still changing or was updated; run inventory')
            builds = self.builds()
            require(all(builds.values()), 'builds are still active; stop them by submission')
            live = self.resources()
            self.verify_stack(stack, live)
            require(live['bucket'] is None or not self.stored(),
                    'private inputs or uploads remain; remove them or wait for expiry')
            with self.db:
                self.db.execute("UPDATE setups SET state='deleting' WHERE token=?", (row['token'],))
            self.port('cloudformation', 'delete-stack', StackName=stack['StackId'])
        if self.gone():
            with self.db:
                self.db.execute("UPDATE setups SET state='closed' WHERE token=?", (row['token'],))
        return self.inventory()

    def gone(self):
        stack = self.stack()
        # Elapsed time cannot prove a lost creation was never admitted.
        if not stack or stack['StackStatus'] != 'DELETE_COMPLETE':
            return False
        # With the project absent nothing new can start; then look for late builds.
        if any(v is not None for v in self.resources().values()):
            return False
        return all(self.builds().values())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('op', choices=('preview', 'setup', 'inventory', 'teardown'))
    parser.add_argument('--profile', help='AWS CLI profile; required for live operations')
    parser.add_argument('--approve', metavar='DIGEST', help='exact digest for setup or teardown')
    args = parser.parse_args()
    root = Path.home() / '.wharfie-builder'
    if args.op == 'preview':
        print(json.dumps(Setup(root).preview(), indent=2))
        return 0
    gate()
    require(args.profile, 'live operations require --profile')
    tool = Setup(root, profile=args.profile)
    if args.op == 'setup':
        result = tool.setup(args.approve)
    elif args.op == 'teardown':
        result = tool.teardown(args.approve)
    else:
        result = tool.inventory()
    print(json.dumps(result, indent=2))
    done = result['state'] == 'closed' or (args.op != 'teardown' and result['ready'])
    return 0 if done else 3


if __name__ == '__main__':
    os.umask(0o077)
    try:
        sys.exit(main())
    except (OSError, ValueError, TypeError, KeyError, sqlite3.Error, subprocess.SubprocessError) as exc:
        sys.exit(f'refused or unresolved: {str(exc)[:480]}')
