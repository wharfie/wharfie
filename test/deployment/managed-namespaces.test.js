import { describe, expect, it } from '@jest/globals';
import { APPLICATION_STATE_TABLE_NAME } from '../../src/storage/db.js';
import { createSha256Id } from '../../src/contracts/content-id.js';
import { DEPLOYMENT_CAPABILITY_KINDS } from '../../src/deployment/deployment-profile.js';
import { SINGLE_NODE_DATA_ROOT } from '../../src/deployment/single-node-cloud-init.js';
import { createSingleNodeDeploymentJournalPaths } from '../../src/deployment/single-node-deployment-journal.js';
import { getSingleNodeRemoteArtifactPaths } from '../../src/deployment/single-node-remote-activation.js';

const artifactId = createSha256Id({ prefix: 'waf1', payload: 'synthetic' });
const deploymentInstanceId = createSha256Id({
  prefix: 'wsnd1',
  payload: 'placement',
});
const incarnationId = createSha256Id({ prefix: 'wsnc1', payload: 'lifetime' });
const desired = { deploymentInstanceId, artifact: { artifactId } };

describe('managed storage namespaces', () => {
  it('keeps even app IDs spelled like internal directories in the application slot', () => {
    const remote = getSingleNodeRemoteArtifactPaths(desired, incarnationId);
    expect(remote.remoteArtifactPath).toBe(
      `${SINGLE_NODE_DATA_ROOT}/deployments/${deploymentInstanceId}/artifacts/${artifactId}/app-sea`,
    );
    expect(remote.temporaryPath).toBe(
      `${remote.artifactDirectory}/.app-sea.upload-${incarnationId}`,
    );
    expect(new Set(DEPLOYMENT_CAPABILITY_KINDS).size).toBe(
      DEPLOYMENT_CAPABILITY_KINDS.length,
    );
    for (const appId of [
      ...DEPLOYMENT_CAPABILITY_KINDS,
      'control',
      'deployments',
      'artifacts',
      'journal',
      'a'.repeat(63),
    ]) {
      const paths = createSingleNodeDeploymentJournalPaths({
        appId,
        deploymentInstanceId,
        dataRoot: SINGLE_NODE_DATA_ROOT,
      });
      const state = `${SINGLE_NODE_DATA_ROOT}/applications/${appId}/state`;
      expect(paths.applicationStatePath).toBe(`${state}/application-state`);
      expect(paths.controlPath).toBe(`${state}/control`);
      expect(paths.journalRoot).toBe(
        `${state}/control/single-node-deployments/v3/${deploymentInstanceId}/journal`,
      );
      expect(paths.executionLedgerTable).not.toBe(APPLICATION_STATE_TABLE_NAME);
    }
  });

  it('refuses alternate segments before path normalization', () => {
    const escape = '../applications/control/state/application-state';
    expect(() =>
      getSingleNodeRemoteArtifactPaths(
        { ...desired, deploymentInstanceId: escape },
        incarnationId,
      ),
    ).toThrow();
    expect(() =>
      getSingleNodeRemoteArtifactPaths(
        { ...desired, artifact: { artifactId: escape } },
        incarnationId,
      ),
    ).toThrow();
    expect(() => getSingleNodeRemoteArtifactPaths(desired, escape)).toThrow();
    expect(() =>
      createSingleNodeDeploymentJournalPaths({
        appId: escape,
        deploymentInstanceId,
        dataRoot: SINGLE_NODE_DATA_ROOT,
      }),
    ).toThrow(/canonical logical ID/);
  });
});
