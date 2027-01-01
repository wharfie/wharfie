import { describe, expect, it } from '@jest/globals';

import { promises as fsp } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import appApi, {
  createFileBatchStore,
  defineApp,
  invokeActivity,
  runResumableBatch,
  workloadProgress,
} from '../../../src/app.js';
import * as singleNodeDeploymentApi from '../../../src/single-node-deployment.js';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

describe('docs command surface', () => {
  it('keeps the runtime app API aligned with its declared public exports', async () => {
    const runtimeModule = await import('../../../src/app.js');

    expect(Object.keys(runtimeModule).sort()).toEqual([
      'createFileBatchStore',
      'default',
      'defineApp',
      'invokeActivity',
      'runResumableBatch',
      'workloadProgress',
    ]);
    expect(appApi).toEqual({
      createFileBatchStore,
      defineApp,
      invokeActivity,
      runResumableBatch,
      workloadProgress,
    });
  });

  it('exposes the provider-neutral single-node authoring API', () => {
    expect(Object.keys(singleNodeDeploymentApi).sort()).toEqual([
      'SINGLE_NODE_DEPLOYMENT_MODE',
      'SINGLE_NODE_MACHINE',
      'createAwsSingleNodeDeploymentProvider',
      'createHetznerSingleNodeDeploymentProvider',
      'createSingleNodeDeploymentIntent',
    ]);
  });

  it('narrows the published npm surface to supported CLI modules', async () => {
    const packageJson = JSON.parse(
      await fsp.readFile(path.join(repoRoot, 'package.json'), 'utf8'),
    );

    expect(packageJson.files).not.toContain('src/core/**');
    for (const root of [
      'application-state',
      'contracts',
      'deployment',
      'execution',
      'host',
      'ledger',
      'operator',
      'packaging',
      'service',
      'storage',
    ])
      expect(packageJson.files).toContain(`src/${root}/**`);
    expect(packageJson.files).toContain('src/cli/**');
    expect(packageJson.files).not.toContain('src/');
    expect(
      packageJson.files.some((/** @type {string} */ entry) =>
        entry.startsWith('!'),
      ),
    ).toBe(false);
    expect(Object.keys(packageJson.exports).sort()).toEqual([
      '.',
      './app',
      './package.json',
      './single-node-deployment',
    ]);
    expect(packageJson.files).not.toContain('src/deployment-profile.js');
    expect(packageJson.files).not.toContain('src/deployment-profile.d.ts');
  });
});
