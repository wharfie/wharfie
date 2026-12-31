import { describe, expect, it } from '@jest/globals';
import { APPLICATION_STATE_TABLE_NAME } from '../../../src/storage/db.js';
import { createApplicationStateBusinessKey } from '../../../src/ledger/destinations/application-state.js';
import { createSha256Id } from '../../../src/contracts/content-id.js';
import { getDeploymentArtifactStageObjectLocation } from '../../../quarantine/aws-controller/src/deployment-artifact-stage.js';
import { getAwsSingleNodeManagedArtifactObjectLocation } from '../../../quarantine/aws-controller/src/deployment-aws-runtime-identity-contract.js';
import { DEPLOYMENT_CONTROL_BUCKET_VERSIONING_READY_KEY } from '../../../quarantine/aws-controller/src/deployment-control-bucket.js';
import {
  DEPLOYMENT_CONTROL_TABLE_NAME,
  getDeploymentControlHeadRecordKey,
  getDeploymentControlHostActivationAuthorityRecordKey,
} from '../../../quarantine/aws-controller/src/deployment-control-table.js';
import { createAwsProviderScope } from '../../../src/deployment/deployment-provider-scope.js';
import { createDeploymentIncarnationId } from '../../../quarantine/aws-controller/src/deployment-resource-binding.js';
import { getDeploymentServiceHealthObjectLocation } from '../../../quarantine/aws-controller/src/deployment-service-health.js';
import { assertLogicalId } from '../../../src/contracts/logical-id.js';

const artifactId = createSha256Id({ prefix: 'waf1', payload: 'synthetic' });
describe('managed storage namespaces', () => {
  it('keeps exact managed keys out of user data even when supplied verbatim as business keys', () => {
    const providerScope = createAwsProviderScope({
      partition: 'aws',
      accountId: '123456789012',
      region: 'us-east-1',
    });
    const instance = createSha256Id({ prefix: 'wdi1', payload: 'instance' });
    const stage = getDeploymentArtifactStageObjectLocation(
      providerScope,
      artifactId,
    );
    const current = getAwsSingleNodeManagedArtifactObjectLocation({
      providerScope,
      deploymentInstanceId: instance,
      incarnationId: createDeploymentIncarnationId(Buffer.alloc(32, 1)),
    });
    const health = getDeploymentServiceHealthObjectLocation(providerScope, {
      runtimeRoleId: 'AROA1234567890EXAMPLE',
      nodeProviderResourceId: 'i-0123456789abcdef0',
    });
    expect(stage.bucketName).toBe(current.bucketName);
    expect(health.bucketName).toBe(current.bucketName);
    expect(DEPLOYMENT_CONTROL_TABLE_NAME).not.toBe(
      APPLICATION_STATE_TABLE_NAME,
    );
    const keys = [
      stage.key,
      current.key,
      health.key,
      DEPLOYMENT_CONTROL_BUCKET_VERSIONING_READY_KEY,
      getDeploymentControlHeadRecordKey(instance),
      getDeploymentControlHostActivationAuthorityRecordKey(instance),
    ];
    expect(keys.map((key) => key.split('/')[0])).toEqual([
      'stage',
      'artifact',
      'health',
      'control',
      'head',
      'host-activation-authority',
    ]);
    for (const key of keys) {
      expect(() => assertLogicalId(key)).toThrow();
      const user = createApplicationStateBusinessKey('control-state', key);
      expect(user.resourceId).toMatch(
        /^application-state\/v2\/record\/wak_[A-Za-z0-9_-]{43}$/u,
      );
      expect(keys).not.toContain(user.resourceId);
      expect(() =>
        getDeploymentControlHeadRecordKey(user.resourceId),
      ).toThrow();
      expect(() =>
        getDeploymentArtifactStageObjectLocation(
          providerScope,
          user.resourceId,
        ),
      ).toThrow();
    }
  });
});
