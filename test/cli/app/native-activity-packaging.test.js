import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { existsSync, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { prepareApplicationRevision } from '../../../src/cli/app/compile-application-revision.js';
import { loadApp } from '../../../src/cli/app/load-app.js';
import FunctionResource from '../../../src/core/resources/builds/function-resource.js';
import { getHostBuildTarget } from '../../../src/core/runtime/host-build-target.js';
import { createHostImage } from '../../helpers/native-program.js';

jest.setTimeout(60_000);

// Bundling a native activity needs the module that speaks its protocol.
const describeActivities = existsSync(
  new URL(
    '../../../src/core/lib/code-execution/native-activity.js',
    import.meta.url,
  ),
)
  ? describe
  : describe.skip;

describeActivities('native activity adapter', () => {
  /** @type {string} */
  let dir;
  /** @type {Awaited<ReturnType<typeof prepareApplicationRevision>>} */
  let prepared;

  beforeAll(async () => {
    dir = await fs.realpath(
      await fs.mkdtemp(path.join(tmpdir(), 'wharfie-native-activity-')),
    );
    for (const name of ['first', 'second']) {
      await fs.writeFile(path.join(dir, name), createHostImage(name));
      await fs.chmod(path.join(dir, name), 0o755);
    }
    const native = (/** @type {string} */ name) => ({
      entrypoint: { kind: 'native', path: `./${name}` },
    });
    await fs.writeFile(
      path.join(dir, 'wharfie.app.json'),
      JSON.stringify({
        kind: 'wharfie.native-app',
        schemaVersion: 1,
        app: { id: 'native-activities' },
        target: {
          platform: process.platform,
          architecture: process.arch,
          ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
        },
        cli: native('first'),
        activities: {
          capture: native('first'),
          compare: native('first'),
          publish: native('second'),
        },
      }),
    );
    prepared = await prepareApplicationRevision(await loadApp({ dir }));
  });

  afterAll(async () => {
    await prepared?.cleanup();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  });

  it('shares one adapter per program and none between programs', () => {
    const { capture, compare, publish } = prepared.manifest.activities;
    expect(capture.entrypoint).toMatchObject({
      path: expect.stringMatching(
        /^wharfie-native\/activity-[a-f0-9]{64}\.mjs$/u,
      ),
      export: 'activity',
    });
    expect(compare.entrypoint).toEqual(capture.entrypoint);
    expect(publish.entrypoint).not.toEqual(capture.entrypoint);
  });

  it('bundles only the program an activity uses', async () => {
    const { activities } = prepared.manifest;
    const digest = (/** @type {string} */ name) =>
      activities[name].entrypoint.path.match(/[a-f0-9]{64}/u)[0];
    const resource = new FunctionResource({
      name: 'publish',
      properties: {
        functionName: 'publish',
        entrypoint: {
          path: path.join(prepared.appDir, activities.publish.entrypoint.path),
          export: 'activity',
        },
        buildTarget: getHostBuildTarget(),
      },
    });
    const bundle = await resource.esbuild();
    expect(bundle).toContain(digest('publish'));
    expect(bundle).not.toContain(digest('capture'));
    expect(bundle).not.toContain(dir);
  });
});
