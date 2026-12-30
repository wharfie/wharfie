"""Provider-free setup and teardown faults. Every provider reply here is a fake."""

from contextlib import closing
import json
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from codebuild import CodeBuild
from dispatch import decode, encode
import provision
from provision import ProviderError, Setup
from serverless.reservations import Reservations


ACCOUNT = '111111111111'
NAME = 'wharfie-proof'
STACK = f'arn:aws:cloudformation:us-east-1:{ACCOUNT}:stack/{NAME}/00000000-0000-0000-0000-000000000001'
OPEN = dict(two_provider_proof='ROADMAP.md', capability_decision='PROJECT.md')


def resolved(fields):
    """CloudFormation's own substitution, applied while decoding the template."""
    if set(fields) == {'Fn::Sub'}:
        return (fields['Fn::Sub'].replace('${ProjectName}', NAME).replace('${AWS::Region}', 'us-east-1')
                .replace('${AWS::AccountId}', ACCOUNT))
    return {'AWS::AccountId': ACCOUNT}.get(fields['Ref'], fields['Ref']) if set(fields) == {'Ref'} else fields


class Fake:
    """Minimal provider state. `lose` applies an operation, then drops its reply."""

    def __init__(self):
        self.calls, self.account, self.lose, self.drop = [], ACCOUNT, None, None
        self.found, self.live, self.runs, self.pages = None, {}, {}, None
        self.versions, self.uploads, self.attached = [], [], []
        self.leftover = {}
        self.policy, self.versioning = {}, {}
        self.lifecycle = dict(Rules=[dict(ID='expire-private-inputs', Status='Enabled', Filter=dict(Prefix=''),
                                          Expiration=dict(Days=1),
                                          AbortIncompleteMultipartUpload=dict(DaysAfterInitiation=1))])

    def count(self, operation):
        return sum(name == operation for name, _ in self.calls)

    def __call__(self, service, operation, **params):
        self.calls.append((operation, params))
        if self.drop == operation:
            raise TimeoutError
        reply = getattr(self, operation.replace('-', '_'))(params)
        if self.lose == operation:
            self.lose = None
            raise TimeoutError
        return reply

    def get_caller_identity(self, _):
        return dict(Account=self.account, Arn=f'arn:aws:iam::{self.account}:user/operator')

    def describe_stacks(self, params):
        name, stack = params['StackName'], self.found
        if not stack or (name != stack['StackId'] and (
                name != stack['StackName'] or stack['StackStatus'] == 'DELETE_COMPLETE')):
            raise ProviderError('ValidationError', f'Stack with id {name} does not exist')
        return dict(Stacks=[stack])

    def create_stack(self, params):
        self.found = dict(StackId=STACK, StackName=params['StackName'], StackStatus='CREATE_COMPLETE',
                          Tags=params['Tags'], Parameters=params['Parameters'])
        self.template = params['TemplateBody']
        source = decode(self.template)['Resources']['Project']['Properties']['Source']
        tag = dict(Key='wharfie:stack-id', Value=STACK)
        digest = 'a' * 64
        bucket = {p['ParameterKey']: p['ParameterValue'] for p in params['Parameters']}.get('BucketName', '')
        role = json.loads(self.template.replace('${Bucket}', bucket),
                          object_hook=resolved)['Resources']['Role']['Properties']
        self.policy = dict(PolicyDocument=role['Policies'][0]['PolicyDocument'])
        role = dict(Tags=[tag], AssumeRolePolicyDocument=role['AssumeRolePolicyDocument'])
        self.live = dict(role=dict(Role=role), bucket=dict(TagSet=[tag]), project=dict(
            tags=[dict(key=tag['Key'], value=STACK)],
            name=NAME, serviceRole=f'arn:aws:iam::{ACCOUNT}:role/{NAME}-supervisor',
            timeoutInMinutes=5, queuedTimeoutInMinutes=5, concurrentBuildLimit=1, autoRetryLimit=0,
            source=dict(type='NO_SOURCE', buildspec=source['BuildSpec']),
            cache=dict(type='NO_CACHE'), projectVisibility='PRIVATE',
            artifacts=dict(type='NO_ARTIFACTS'),
            logsConfig=dict(cloudWatchLogs=dict(status='DISABLED'), s3Logs=dict(status='DISABLED')),
            environment=dict(
                image=f'{ACCOUNT}.dkr.ecr.us-east-1.amazonaws.com/wharfie-supervisor@sha256:{digest}',
                type='LINUX_CONTAINER', computeType='BUILD_GENERAL1_MEDIUM', privilegedMode=True,
                imagePullCredentialsType='SERVICE_ROLE', environmentVariables=[])))
        return dict(StackId=STACK)

    def get_template(self, params):
        assert params == dict(StackName=STACK, TemplateStage='Original')
        return dict(TemplateBody=self.template)

    def get_bucket_tagging(self, _):
        return self.live['bucket']

    def delete_stack(self, params):
        assert params == dict(StackName=STACK), 'delete must use the exact recorded ID'
        self.found['StackStatus'] = 'DELETE_COMPLETE'
        self.live = dict(self.leftover)
        return {}

    def batch_get_projects(self, params):
        project = self.live.get('project')
        return dict(projects=[project]) if project else dict(projects=[], projectsNotFound=params['names'])

    def get_role(self, _):
        if 'role' not in self.live:
            raise ProviderError('NoSuchEntity', 'missing')
        return self.live['role']

    def head_bucket(self, params):
        assert params['ExpectedBucketOwner'] == ACCOUNT
        if 'bucket' not in self.live:
            raise ProviderError('404', 'Not Found')
        return {}

    def list_role_policies(self, _):
        return dict(PolicyNames=['supervisor'])

    def list_attached_role_policies(self, _):
        return dict(AttachedPolicies=self.attached)

    def get_role_policy(self, _):
        return self.policy

    def get_bucket_lifecycle_configuration(self, _):
        return self.lifecycle

    def get_bucket_versioning(self, _):
        return self.versioning

    def describe_images(self, params):
        return dict(imageDetails=[dict(params['imageIds'][0])])

    def list_builds(self, params):
        if self.pages:
            return self.pages(params)
        return dict(ids=['unrelated:one', *self.runs])

    def batch_get_builds(self, params):
        return dict(builds=[dict(id=i, projectName=NAME, buildComplete=self.runs[i],
                                 arn=f'arn:aws:codebuild:us-east-1:{ACCOUNT}:build/{i}',
                                 buildStatus='STOPPED' if self.runs[i] else 'IN_PROGRESS')
                            for i in params['ids']])

    def list_object_versions(self, _):
        return dict(Versions=self.versions, IsTruncated=False)

    def list_multipart_uploads(self, _):
        return dict(Uploads=self.uploads, IsTruncated=False)


class Lifecycle(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name) / 'private'
        self.root.mkdir(mode=0o700)
        self.profile = dict(destination=f'{ACCOUNT}/us-east-1', image='b' * 64, max_seconds=300,
                            max_bytes=1048576, micros_per_second=2, target='x86_64-unknown-linux-gnu')
        self.config = dict(project=NAME, bucket='private-fixture', supervisor='a' * 64, slots=1,
                           allowance=1200, quantum=60, minimum=60)
        self.write()
        self.port = Fake()

    def write(self, **changes):
        (self.root / 'serverless.json').write_bytes(encode(self.profile))
        (self.root / 'codebuild.json').write_bytes(encode(dict(self.config, **changes)))

    def tool(self):
        tool = Setup(self.root, self.port)
        self.addCleanup(tool.db.close)
        return tool

    def created(self):
        tool = self.tool()
        self.assertTrue(tool.setup(tool.digest)['ready'])
        return tool

    def test_preview_is_offline_and_leaves_no_record(self):
        with patch('subprocess.run') as run:
            preview = Setup(self.root).preview()
        run.assert_not_called()
        self.assertEqual((preview['launches'], preview['maxBuildMicros'], preview['live']), (0, 600, False))
        self.assertFalse((self.root / 'provision.sqlite').exists())

    def test_unpinned_or_unbounded_configuration_is_refused(self):
        for change in (dict(slots=3), dict(slots=True), dict(supervisor='latest'),
                       dict(project='other-proof'), dict(extra=1), dict(seed='unpinned'), dict(allowance=599)):
            with self.subTest(change), self.assertRaises(ValueError):
                self.write(**change)
                Setup(self.root)

    def test_committed_gate_is_closed_before_any_process_starts(self):
        self.assertEqual(provision.GATE, dict(two_provider_proof=None, capability_decision=None))
        partial = [dict(OPEN, two_provider_proof=None), dict(OPEN, capability_decision=None),
                   dict(OPEN, capability_decision='ROADMAP.md'), dict(OPEN, capability_decision='missing.md')]
        with patch('subprocess.run') as run:
            for state in [{}, *partial]:
                with patch.dict(provision.GATE, state), self.assertRaisesRegex(ValueError, 'not-now'):
                    provision.Aws('operator', 'us-east-1')
            for op in ('setup', 'inventory', 'teardown'):
                with patch('sys.argv', ['provision.py', op, '--profile', 'operator']), \
                        self.assertRaisesRegex(ValueError, 'not-now'):
                    provision.main()
        run.assert_not_called()

    def test_adapter_pins_identity_and_never_retries(self):
        reply = SimpleNamespace(returncode=254, stdout='', stderr=(
            '\nAn error occurred (Throttling) when calling the CreateStack operation '
            '(reached max retries: 0): Rate exceeded\n'))
        with patch.dict(provision.GATE, OPEN), patch('subprocess.run', return_value=reply) as run, \
                patch.dict('os.environ', dict(AWS_ACCESS_KEY_ID='ambient', AWS_ENDPOINT_URL='http://x')):
            with self.assertRaises(ProviderError) as caught:
                provision.Aws('operator', 'eu-west-1')('cloudformation', 'create-stack', StackName=NAME)
            self.assertEqual((caught.exception.code, caught.exception.message),
                             ('Throttling', 'Rate exceeded'))
            reply.stderr = 'connection reset'
            with self.assertRaisesRegex(ProviderError, 'Unknown'):
                provision.Aws('operator', 'eu-west-1')('sts', 'get-caller-identity')
        self.assertEqual(run.call_count, 2)
        command, env = run.call_args_list[0].args[0], run.call_args_list[0].kwargs['env']
        self.assertEqual(command[3:7], ['--profile', 'operator', '--region', 'eu-west-1'])
        self.assertEqual({k for k in env if k.startswith('AWS_')},
                         {'AWS_MAX_ATTEMPTS', 'AWS_IGNORE_CONFIGURED_ENDPOINT_URLS'})
        self.assertEqual(env['AWS_MAX_ATTEMPTS'], '1')

    def test_template_matches_the_submission_contract_and_least_privilege(self):
        plan = Setup(self.root).plan
        resources = plan['template']['Resources']
        self.assertEqual({r['Type'] for r in resources.values()}, {
            'AWS::S3::Bucket', 'AWS::S3::BucketPolicy', 'AWS::IAM::Role', 'AWS::CodeBuild::Project'})
        project = resources['Project']['Properties']
        launch = CodeBuild.parameters(SimpleNamespace(
            plan={}, config=self.config, profile=self.profile, project=NAME, seconds=300,
            image=plan['supervisor']), 'dispatch', 'digest')
        self.assertEqual(launch['environmentTypeOverride'], project['Environment']['Type'])
        self.assertEqual(launch['computeTypeOverride'], project['Environment']['ComputeType'])
        self.assertEqual(launch['queuedTimeoutInMinutesOverride'], project['QueuedTimeoutInMinutes'])
        self.assertEqual(str(launch['timeoutInMinutesOverride']), plan['parameters']['TimeoutMinutes'])
        self.assertEqual(launch['autoRetryLimitOverride'], project['AutoRetryLimit'])
        self.assertFalse({'Triggers', 'VpcConfig'} & set(project) or 'Fleet' in project['Environment'])
        policy, = resources['Role']['Properties']['Policies']
        grants = {s['Sid']: (s['Action'], s['Resource']) for s in policy['PolicyDocument']['Statement']}
        self.assertEqual(set(grants), {'ReadInputs', 'CreateResult', 'PullSupervisor', 'RegistryLogin'})
        self.assertEqual(grants['ReadInputs'], ('s3:GetObject', [
            {'Fn::Sub': 'arn:aws:s3:::${Bucket}/*/input'}, {'Fn::Sub': 'arn:aws:s3:::${Bucket}/*/cancel'}]))
        self.assertEqual(grants['CreateResult'],
                         ('s3:PutObject', {'Fn::Sub': 'arn:aws:s3:::${Bucket}/*/result'}))
        conditions = {s['Sid']: s['Condition'] for s in policy['PolicyDocument']['Statement']
                      if 'Condition' in s}
        self.assertEqual(conditions, {'CreateResult': {'Null': {'s3:if-none-match': 'false'}}})
        self.assertEqual([k for k, (_, resource) in grants.items() if resource == '*'], ['RegistryLogin'])
        rule, = resources['Bucket']['Properties']['LifecycleConfiguration']['Rules']
        self.assertEqual((rule['ExpirationInDays'], rule['AbortIncompleteMultipartUpload']),
                         (1, dict(DaysAfterInitiation=1)))

    def test_lost_create_reply_is_adopted_by_token_without_a_second_create(self):
        tool = self.tool()
        self.port.lose = 'create-stack'
        with self.assertRaises(TimeoutError):
            tool.setup(tool.digest)
        self.assertIsNone(tool.record()['stack'])
        result = self.tool().setup(tool.digest)
        self.assertEqual((result['ready'], result['stack']), (True, STACK))
        self.assertEqual(self.port.count('create-stack'), 1)
        self.assertNotIn('start-build', [name for name, _ in self.port.calls])

    def test_elapsed_time_does_not_resolve_a_lost_create(self):
        tool = self.tool()
        self.port.drop = 'create-stack'
        with self.assertRaises(TimeoutError):
            tool.setup(tool.digest)
        self.assertFalse(tool.setup(tool.digest)['ready'])
        self.assertEqual(tool.teardown(tool.digest)['state'], 'requested')
        with patch('time.time', return_value=tool.record()['created'] + 86400):
            self.assertEqual(tool.teardown(tool.digest)['state'], 'requested')
        self.assertEqual((self.port.count('create-stack'), self.port.count('delete-stack')), (1, 0))

    def test_stack_and_live_ownership_must_still_match_before_delete(self):
        tool = self.created()
        for resource, key in [(self.port.live['project'], 'tags'), (self.port.live['role']['Role'], 'Tags'),
                              (self.port.live['bucket'], 'TagSet'), (self.port.found, 'Tags')]:
            with patch.dict(resource, {key: []}), self.assertRaises(ValueError):
                tool.teardown(tool.digest)
        self.port.template = '{"Resources": {}}'
        with self.assertRaisesRegex(ValueError, 'template differs'):
            tool.teardown(tool.digest)
        self.assertEqual(self.port.count('delete-stack'), 0)

    def test_foreign_stack_is_never_adopted_or_deleted(self):
        tool = self.tool()
        self.port.drop = 'create-stack'
        with self.assertRaises(TimeoutError):
            tool.setup(tool.digest)
        self.port.create_stack(dict(StackName=NAME, Parameters=[], Tags=[dict(Key=provision.TAG, Value='x')],
                                    TemplateBody=encode(tool.plan['template']).decode()))
        for operation in (tool.inventory, lambda: tool.teardown(tool.digest)):
            with self.assertRaisesRegex(ValueError, 'not owned'):
                operation()
        self.assertEqual(self.port.count('delete-stack'), 0)

    def test_setup_refuses_wrong_approval_account_or_existing_name(self):
        tool = self.tool()
        with self.assertRaisesRegex(ValueError, 'approve'):
            tool.setup('0' * 64)
        self.assertEqual(self.port.calls, [])
        self.port.account = '2' * 12
        with self.assertRaisesRegex(ValueError, 'wrong AWS account'):
            tool.setup(tool.digest)
        self.port.account = ACCOUNT
        self.port.live = dict(bucket={})
        with self.assertRaisesRegex(ValueError, 'already in use'):
            tool.setup(tool.digest)
        self.assertIsNone(tool.record())
        self.assertEqual(self.port.count('create-stack'), 0)

    def test_changed_project_or_role_is_not_ready(self):
        tool = self.created()
        for change in (dict(projectVisibility='PUBLIC_READ'), dict(cache=dict(type='LOCAL'))):
            with patch.dict(self.port.live['project'], change):
                self.assertFalse(tool.inventory()['ready'])
        self.port.live['project']['environment']['fleet'] = dict(fleetArn='idle')
        self.port.attached = [dict(PolicyName='Administrator')]
        result = tool.inventory()
        self.assertFalse(result['ready'])
        self.assertEqual(result['problems'], ['project configuration differs', 'role policies differ'])

    def test_setup_refuses_a_deleted_project_name_with_build_history(self):
        tool = self.tool()
        self.port.pages = lambda args: (dict(ids=[NAME + ':old']) if args else
                                        dict(ids=['unrelated:one'], nextToken='later'))
        with self.assertRaisesRegex(ValueError, 'prior builds'):
            tool.setup(tool.digest)
        self.assertIsNone(tool.record())
        self.assertEqual(self.port.count('create-stack'), 0)

    def test_changed_permission_text_or_retention_is_not_ready(self):
        tool = self.created()
        rule, = self.port.lifecycle['Rules']
        wider = json.loads(json.dumps(self.port.policy).replace('/*/result', '/*'))
        for state, change, problem in [
                (self.port.policy, wider, 'role permissions differ'),
                (self.port.live['role']['Role'], dict(AssumeRolePolicyDocument={}), 'role permissions differ'),
                (self.port.versioning, dict(Status='Suspended'), 'bucket retention differs'),
                (self.port.lifecycle, dict(Rules=[]), 'bucket retention differs'),
                (rule, dict(Expiration=dict(Days=30)), 'bucket retention differs'),
                (rule, dict(Filter=dict(Prefix='elsewhere/')), 'bucket retention differs')]:
            with self.subTest(change), patch.dict(state, change):
                self.assertEqual(tool.inventory()['problems'], [problem])
        self.assertTrue(tool.inventory()['ready'])

    def test_teardown_waits_for_builds_inputs_and_reservations(self):
        tool = self.created()

        # A failed inventory of local reservations must not look like an empty ledger.
        with patch.object(Path, 'lstat', side_effect=PermissionError('unavailable')), \
                self.assertRaises(PermissionError):
            tool.reservations()

        def refused(reason):
            with self.assertRaisesRegex(ValueError, reason):
                tool.teardown(tool.digest)

        self.port.found['StackStatus'] = 'CREATE_IN_PROGRESS'
        refused('still changing')
        self.port.found['StackStatus'] = 'CREATE_COMPLETE'
        self.port.runs = {NAME + ':one': False}
        refused('still active')
        self.port.runs = {NAME + ':one': True}
        self.port.versions = [dict(Key='dispatch/input')]
        refused('inputs or uploads')
        self.port.versions, self.port.uploads = [], [dict(UploadId='partial')]
        refused('inputs or uploads')
        self.port.uploads = []
        with closing(Reservations(self.root / 'codebuild.sqlite', self.profile['destination'],
                                  1, 1200, 60, 60, 2).db) as db, db:
            db.execute("INSERT INTO jobs VALUES('first','d','unknown',600,NULL,'x')")
        refused('unsettled')
        self.assertEqual(self.port.count('delete-stack'), 0)
        with closing(Reservations(self.root / 'codebuild.sqlite', self.profile['destination'],
                                  1, 1200, 60, 60, 2).db) as db:
            self.assertEqual(db.execute('SELECT status,micros FROM jobs').fetchone()[:], ('unknown', 600))

    def test_repeated_page_token_is_not_a_complete_inventory(self):
        tool = self.created()
        self.port.runs = {NAME + ':active': False}
        self.port.pages = lambda args: dict(ids=[] if args else list(self.port.runs), nextToken='again')
        with self.assertRaisesRegex(ValueError, 'incomplete'):
            tool.teardown(tool.digest)
        # A fresh process gets a complete but empty list. The earlier build still counts.
        self.port.pages, self.port.runs = None, {}
        with self.assertRaisesRegex(ValueError, 'incomplete build inventory'):
            self.tool().teardown(tool.digest)
        self.assertEqual(self.port.count('delete-stack'), 0)

    def test_cleanup_needs_evidence_beyond_the_stack_status(self):
        tool = self.created()
        self.port.runs = {NAME + ':one': True}
        self.port.lose = 'delete-stack'
        self.port.leftover = dict(role={})
        with self.assertRaises(TimeoutError):
            tool.teardown(tool.digest)
        result = tool.teardown(tool.digest)
        self.assertEqual((result['state'], result['stackStatus'], result['resources']['role']),
                         ('deleting', 'DELETE_COMPLETE', 'present'))
        self.port.live = {}
        self.port.runs[NAME + ':late'] = False
        self.assertEqual(tool.teardown(tool.digest)['activeBuilds'], [NAME + ':late'])
        self.assertEqual(tool.record()['state'], 'deleting')
        self.port.runs = {NAME + ':late': True}  # the earlier build's record vanished
        with self.assertRaisesRegex(ValueError, 'incomplete build inventory'):
            tool.teardown(tool.digest)
        self.assertEqual(tool.record()['state'], 'deleting')
        self.port.runs[NAME + ':one'] = True
        self.assertEqual(tool.teardown(tool.digest)['state'], 'closed')
        self.port.live = dict(bucket={})
        with self.assertRaisesRegex(ValueError, 'cleanup no longer confirmed'):
            tool.teardown(tool.digest)
        self.assertEqual(self.port.count('delete-stack'), 1)

    def test_teardown_keeps_the_recorded_plan_after_configuration_changes(self):
        digest = self.created().digest
        self.write(slots=2, bucket='another-bucket')
        tool = self.tool()
        self.assertNotEqual(tool.digest, digest)
        self.assertTrue(tool.inventory()['ready'])
        self.assertEqual(tool.teardown(digest)['state'], 'closed')
        heads = [p['Bucket'] for name, p in self.port.calls if name == 'head-bucket']
        self.assertEqual(set(heads), {'private-fixture'})

    def test_timeouts_are_reported_as_unresolved(self):
        with patch.dict(provision.GATE, OPEN), \
                patch('subprocess.run', side_effect=subprocess.TimeoutExpired('aws', 60)):
            with self.assertRaisesRegex(ProviderError, 'Timeout'):
                provision.Aws('operator', 'us-east-1')('sts', 'get-caller-identity')


if __name__ == '__main__':
    unittest.main()
