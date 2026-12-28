/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { once } from 'node:events';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';

import { kitchenSinkExternalDependencies } from '../../fixtures/apps/native-kitchen-sink/config.js';
import {
  cleanupIsolatedAuthoredAppFixtures,
  createIsolatedAuthoredAppFixture,
} from '../../helpers/isolated-authored-app.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '../../..');
const binPath = path.join(repoRoot, 'bin', 'wharfie');
const authoredHelloWorldDir = path.join(
  repoRoot,
  'test',
  'fixtures',
  'apps',
  'authored-hello-world',
);
const kitchenSinkDir = path.join(
  repoRoot,
  'test',
  'fixtures',
  'apps',
  'native-kitchen-sink',
);
/** @type {Array<ReturnType<typeof createIsolatedAuthoredAppFixture>>} */
const authoredAppFixtures = [];

afterEach(() => {
  cleanupIsolatedAuthoredAppFixtures(authoredAppFixtures);
});

/** @returns {string} - Fresh copy of the tracked authored application. */
function createHelloWorldDirectory() {
  const fixture = createIsolatedAuthoredAppFixture(authoredHelloWorldDir, {
    prefix: 'wharfie-app-command-app-',
  });
  authoredAppFixtures.push(fixture);
  return fixture.appDir;
}

/**
 * @param {string[]} args - args.
 * @param {import('node:child_process').SpawnSyncOptions} [options] - options.
 * @returns {import('node:child_process').SpawnSyncReturns<string>} - Result.
 */
function runCli(args, options = {}) {
  return /** @type {import('node:child_process').SpawnSyncReturns<string>} */ (
    spawnSync(process.execPath, [binPath, ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      ...options,
    })
  );
}

describe('wharfie app commands', () => {
  it.each([
    [['--version'], /^\d+\.\d+\.\d+/],
    [['app', 'run', '--help'], /Usage: wharfie app run/],
    [['app', 'prepare-inputs', '--capabilities'], /"supervised-helpers"/],
    [
      ['app', 'run', 'echo-event', '--input={"who":"explicit"}'],
      /hello explicit/,
    ],
    [['app', 'run', 'echo-event', '--input', ''], /hello world/],
    [['ops', 'list', '--json'], /wharfie\.execution-ledger\.run-page/],
  ])(
    'finishes %j while the parent keeps stdin open',
    async (args, expected) => {
      const cwd = createHelloWorldDirectory();
      const root = path.dirname(cwd);
      const child = spawn(process.execPath, [binPath, ...args], {
        cwd,
        stdio: 'pipe',
        env: {
          PATH: process.env.PATH,
          HOME: root,
          TMPDIR: root,
          WHARFIE_CONTROL_ADAPTER: 'vanilla',
          WHARFIE_CONTROL_PATH: path.join(root, 'control'),
        },
        timeout: 15_000,
        killSignal: 'SIGKILL',
      });
      const [[code, signal], stdout, stderr] = await Promise.all([
        once(child, 'close'),
        text(child.stdout),
        text(child.stderr),
      ]);
      expect({ code, signal, stderr }).toEqual({
        code: 0,
        signal: null,
        stderr: '',
      });
      expect(stdout).toMatch(expected);
    },
    30_000,
  );

  it('runs a demo activity from the CLI with --input JSON', () => {
    const helloWorldDir = createHelloWorldDirectory();
    const result = runCli([
      'app',
      'run',
      'echo-event',
      '--dir',
      helloWorldDir,
      '--input',
      '{"who":"cli-user"}',
      '--caller-metadata',
      '{"requestId":"cli-request"}',
      '--no-pretty',
    ]);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      who: 'cli-user',
      message: 'hello cli-user',
      requestId: 'cli-request',
    });
  });

  it('runs a demo activity from the CLI using stdin JSON as input', () => {
    const helloWorldDir = createHelloWorldDirectory();
    // Check inheritance while loading the manifest, before activity isolation.
    appendFileSync(
      path.join(helloWorldDir, 'wharfie.app.js'),
      `
import { execFileSync } from 'node:child_process';
const inherited = execFileSync(process.execPath, ['-p', 'process.env.stdin'], { encoding: 'utf8' });
if (inherited.trim() !== 'caller-owned') throw new Error('stdin environment changed');
`,
    );
    const result = runCli(
      ['app', 'run', 'echo-event', '--dir', helloWorldDir, '--no-pretty'],
      {
        input: '{"who":"stdin-user"}',
        env: { ...process.env, stdin: 'caller-owned' },
      },
    );

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      who: 'stdin-user',
      message: 'hello stdin-user',
      requestId: null,
    });
  });

  it('passes large UTF-8 input intact even when it exceeds the process environment limit', () => {
    const dir = createHelloWorldDirectory();
    const who = '€'.repeat(30_000);
    // Exceed exec's environment limit without exceeding the separate 1 MiB
    // encoded activity attempt limit after parsing.
    const result = runCli(['app', 'run', 'echo-event', '--dir', dir], {
      input: JSON.stringify({ who }) + ' '.repeat(1_100_000),
    });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).who).toBe(who);
  });

  it('rejects malformed UTF-8 rather than silently substituting a character', () => {
    const dir = createHelloWorldDirectory();
    const result = runCli(['app', 'run', 'echo-event', '--dir', dir], {
      input: Buffer.from('{"who":"\xff"}', 'latin1'),
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/utf-8/i);
  });

  it('prints the one canonical manifest for the kitchen-sink fixture', () => {
    const result = runCli(['app', 'manifest', kitchenSinkDir, '--no-pretty']);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');

    const payload = JSON.parse(result.stdout);
    expect(payload.schemaVersion).toBe(4);
    expect(payload.app).toEqual({ id: 'kitchen-sink-demo' });
    expect(payload.activities).toEqual({
      start: expect.objectContaining({
        entrypoint: {
          kind: 'node',
          export: 'start',
          path: 'activity.js',
        },
        externalPackages: kitchenSinkExternalDependencies,
      }),
    });
    expect(payload).not.toHaveProperty('functions');
    expect(payload).not.toHaveProperty('capabilities');
  });

  it('refuses invalid or secret-like manifest fields without echoing values', () => {
    const dir = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-secret-manifest-command-'),
    );
    const secret = 'manifest-command-secret-sentinel';

    try {
      writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ type: 'module' }),
      );
      writeFileSync(
        path.join(dir, 'cli.js'),
        'export default async function main() {}\n',
      );
      writeFileSync(
        path.join(dir, 'wharfie.app.js'),
        `export default {
  schemaVersion: 4,
  app: { id: 'secret-manifest-demo' },
  cli: {
    entrypoint: { kind: 'node', path: './cli.js', export: 'default' },
  },
  resources: {
    db: { adapter: 'vanilla', options: { dbPassword: '${secret}' } },
  },
};
`,
      );

      const result = runCli(['app', 'manifest', dir, '--no-pretty']);

      expect(result.status).toBe(1);
      expect(result.stdout).not.toContain(secret);
      expect(result.stderr).toMatch(
        /app\.resources is not supported by schemaVersion 4/i,
      );
      expect(result.stderr).not.toContain(secret);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails helpfully when a requested package target is not declared', () => {
    const dir = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-package-target-command-'),
    );

    try {
      writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ type: 'module' }),
      );
      writeFileSync(
        path.join(dir, 'cli.js'),
        'export default async function main() {}\n',
      );
      writeFileSync(
        path.join(dir, 'wharfie.app.js'),
        `export default {
  schemaVersion: 4,
  app: { id: 'target-command-demo' },
  cli: {
    entrypoint: { kind: 'node', path: './cli.js', export: 'default' },
  },
  targets: [{
    nodeVersion: process.versions.node,
    platform: process.platform,
    architecture: process.arch,
    ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
  }],
};
`,
      );

      const result = runCli([
        'app',
        'package',
        dir,
        '--target',
        'node99.99.99-linux-x64-glibc',
        '--no-pretty',
      ]);

      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Unknown target');
      expect(result.stderr).toContain('node99.99.99-linux-x64-glibc');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
