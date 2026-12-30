"""The controller's only AWS access: provision.Aws, scoped to one recorded and verified setup."""

import base64
import hashlib
from pathlib import Path
import tempfile

from dispatch import MAX_PACKET, MAX_REPLY, encode, regular, require, sha
from provision import ProviderError, Setup, configured


def checksum(data):
    return base64.b64encode(hashlib.sha256(data).digest()).decode()


class Port:
    """Single calls without retries. Constructing it with a profile requires both gate records."""

    def __init__(self, root, aws=None, *, profile=None):
        self.root = root
        self.setup = Setup(root, aws, profile=profile)
        self.aws = self.setup.port
        require(self.aws is not None, 'need a provider port')
        self.digest = self.setup.digest  # record() can replace the plan, but not our bucket or region
        self.project = self.setup.plan['project']
        self.scope = dict(Bucket=self.setup.plan['bucket'], ExpectedBucketOwner=self.setup.account)

    def snapshot(self, digest):
        wanted = configured(self.root)
        require(digest == self.digest == sha(encode(wanted)), 'controller configuration changed')
        return wanted

    def ready(self, digest):
        """Before a launch the whole setup must still match the approved plan."""
        self.snapshot(digest)
        state = self.setup.inventory()
        require(state['ready'] and state['digest'] == digest,
                'setup is not ready or the configuration changed; run provision.py inventory')

    def owned(self, digest):
        """Recovery tolerates drift that blocks a launch, but never another stack, account or bucket."""
        setup, wanted = self.setup, self.snapshot(digest)
        require(setup.record() and all(setup.plan[k] == wanted[k] for k in ('destination', 'parameters')),
                'configuration is not the recorded setup')
        setup.identity()
        stack, live = setup.stack(), setup.resources()
        require(stack and stack['StackStatus'] == 'CREATE_COMPLETE'
                and all(v is not None for v in live.values()), 'setup is incomplete')
        setup.verify_stack(stack, live)

    def put_once(self, bucket, key, data):
        """Create one private object. S3 checks its digest and refuses to replace an existing key."""
        require(bucket == self.scope['Bucket'] and len(data) <= MAX_PACKET, 'unexpected upload')
        digest = checksum(data)
        with tempfile.NamedTemporaryFile(dir=self.root) as stream:  # mode 0600, never an argument
            stream.write(data)
            stream.flush()
            reply = self.aws('s3api', 'put-object', body=stream.name, Key=key, IfNoneMatch='*',
                             ChecksumSHA256=digest, **self.scope)
        require(reply.get('ChecksumSHA256') == digest, 'unverified upload')

    def uploaded(self, dispatch, expected):
        try:
            head = self.aws('s3api', 'head-object', Key=dispatch + '/input',
                            ChecksumMode='ENABLED', **self.scope)
        except ProviderError as error:
            if error.code == '404':
                return False
            raise
        require(head.get('ChecksumSHA256') == expected, 'unverified staged input')
        return True

    def cancel(self, dispatch):
        """Ask the supervisor to stop its own worker. Repeat until the reservation settles."""
        try:
            self.put_once(self.scope['Bucket'], dispatch + '/cancel', b'cancel')
        except ProviderError as error:
            if error.code != 'PreconditionFailed':
                raise

    def start_build(self, **params):
        return self.aws('codebuild', 'start-build', **params)

    def stop_build(self, **params):
        return self.aws('codebuild', 'stop-build', **params)

    def list_builds_for_project(self, **params):
        page = self.aws('codebuild', 'list-builds-for-project', **params)
        self.setup.remember(page['ids'])
        return page

    def batch_get_builds(self, **params):
        return self.aws('codebuild', 'batch-get-builds', **params)

    def result(self, dispatch):
        with tempfile.TemporaryDirectory(dir=self.root) as directory:
            path = Path(directory) / 'result'
            try:
                self.aws('s3api', 'get-object', outfile=path, Key=dispatch + '/result',
                         Range=f'bytes=0-{MAX_REPLY}', **self.scope)
            except ProviderError as error:
                if error.code == 'NoSuchKey':
                    return None
                raise
            return regular(path, MAX_REPLY)

    def discard(self, dispatch, names):
        for name in names:
            self.aws('s3api', 'delete-object', Key=f'{dispatch}/{name}', **self.scope)

    def inventory(self, arn, dispatch):
        """Read what remains. Neither a delete reply nor disabled logging proves absence."""
        prefix = dict(self.scope, Prefix=dispatch + '/')
        objects = self.aws('s3api', 'list-object-versions', **prefix)
        uploads = self.aws('s3api', 'list-multipart-uploads', **prefix)
        require(all(page.get('IsTruncated') is False for page in (objects, uploads)),
                'incomplete storage inventory')
        return dict(arn=arn, dispatch=dispatch, logs=self.logs(arn) if arn else [],
                    objects=[o['Key'] for kind in ('Versions', 'DeleteMarkers')
                             for o in objects.get(kind) or []],
                    uploads=[u['UploadId'] for u in uploads.get('Uploads') or []])

    def logs(self, arn):
        try:
            page = self.aws('logs', 'describe-log-streams', logGroupName='/aws/codebuild/' + self.project,
                            logStreamNamePrefix=arn.rpartition(':')[2])
        except ProviderError as error:
            if error.code == 'ResourceNotFoundException':
                return []
            raise
        require(not page.get('nextToken'), 'incomplete log inventory')
        return [stream['logStreamName'] for stream in page['logStreams']]
