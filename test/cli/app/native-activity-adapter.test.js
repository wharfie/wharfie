import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { prepareApplicationRevision } from '../../../src/cli/app/compile-application-revision.js';
import { loadApp } from '../../../src/cli/app/load-app.js';
import FunctionResource from '../../../src/core/resources/builds/function-resource.js';
import { getHostBuildTarget } from '../../../src/core/runtime/host-build-target.js';
import { invokeManifestActivity } from '../../../src/core/runtime/app-runs.js';
import {
  compileNativeProgram,
  createHostImage,
  hasCompiler,
} from '../../helpers/native-program.js';

jest.setTimeout(60_000);

const describeCompiled = hasCompiler() ? describe : describe.skip;
const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');

describe('native activity adapter', () => {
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

describeCompiled('native activities from source', () => {
  /** @type {string} */
  let root;
  /** @type {string} */
  let dir;

  beforeAll(async () => {
    // Linux names Wharfie's scratch directory after HOME, which is this one.
    // Keep it distinct from the `wharfie-native-` copies checked below.
    root = await fs.realpath(
      await fs.mkdtemp(path.join(tmpdir(), 'native-source-')),
    );
    dir = path.join(root, 'app');
    await fs.mkdir(dir);
    compileNativeProgram(path.join(dir, 'program'));
    const program = { entrypoint: { kind: 'native', path: './program' } };
    await fs.writeFile(
      path.join(dir, 'wharfie.app.json'),
      JSON.stringify({
        kind: 'wharfie.native-app',
        schemaVersion: 1,
        app: { id: 'native-source' },
        target: {
          platform: process.platform,
          architecture: process.arch,
          ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
        },
        cli: program,
        activities: { greet: program },
      }),
    );
  });

  afterAll(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  /**
   * @param {any} input - Activity input.
   * @param {string} [temporary] - Temporary directory name.
   */
  async function runCommand(input, temporary = 'tmp') {
    const TMPDIR = path.join(root, temporary);
    await fs.mkdir(TMPDIR, { recursive: true, mode: 0o700 });
    const result = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'bin/wharfie'),
        ...['app', 'run', 'greet', '--dir', dir, '--no-pretty'],
        ...['--input', JSON.stringify(input)],
      ],
      {
        cwd: root,
        env: { HOME: root, PATH: '', TMPDIR },
        input: '',
        encoding: 'utf8',
        timeout: 50_000,
      },
    );
    const left = await fs.readdir(TMPDIR, { recursive: true });
    expect(left.filter((name) => name.includes('wharfie-native-'))).toEqual([]);
    return result;
  }

  it('runs one through app run and leaves nothing behind', async () => {
    const result = await runCommand({ args: ['Ada'] });
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual({
      variant: 'one',
      activity: 'greet',
    });
    expect((await fs.readdir(dir)).sort()).toEqual([
      'program',
      'wharfie.app.json',
    ]);
  });

  it('reports the error the program chose', async () => {
    const prepared = await prepareApplicationRevision(await loadApp({ dir }));
    try {
      await expect(
        invokeManifestActivity({
          activityName: 'greet',
          input: { args: ['activity-fail'] },
          execution: { kind: 'prepared-source', prepared },
        }),
      ).rejects.toMatchObject({
        name: 'InputError',
        code: 'missing-name',
        message: 'A name is required.',
        terminalType: 'failed',
      });
    } finally {
      await prepared.cleanup();
    }
  });

  it('refuses a temporary directory the supervisor cannot use', async () => {
    const result = await runCommand({ args: ['Ada'] }, 'date=today');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("whose path contains '='");
  });

  it('refuses a world-writable non-sticky temporary directory', async () => {
    const shared = path.join(root, 'shared-tmp');
    await fs.mkdir(shared);
    await fs.chmod(shared, 0o777);
    const result = await runCommand({ args: ['Ada'] }, 'shared-tmp');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'Another user could replace files in the temporary directory',
    );
  });
});
