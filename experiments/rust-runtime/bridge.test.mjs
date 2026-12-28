import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

/**
 * @param {import('node:test').TestContext} t - Owns the temporary build.
 * @param {object} definition - App shorthand passed through the public loader.
 * @param {string} source - CLI and activity module.
 * @returns {object} - Output directory and builder process result.
 */
function buildApp(t, definition, source) {
  const root = mkdtempSync(join(tmpdir(), 'wharfie-bridge-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = join(root, 'app');
  mkdirSync(app);
  writeFileSync(
    join(app, 'wharfie.app.js'),
    `import { defineApp } from '@wharfie/wharfie/app';
     export default defineApp(${JSON.stringify(definition)});`,
  );
  writeFileSync(join(app, 'cli.js'), source);
  // Provide a valid dependency lock so a skipped direct activity would
  // otherwise make it through revision compilation.
  if (definition.activities?.check?.externalPackages) {
    writeFileSync(
      join(app, 'package-lock.json'),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': { dependencies: { semver: '7.7.2' } },
          'node_modules/semver': { version: '7.7.2' },
        },
      }),
    );
  }
  const build = spawnSync(process.execPath, ['prepare.mjs', app], {
    cwd: import.meta.dirname,
    env: { ...process.env, OUT_DIR: root },
    encoding: 'utf8',
  });
  return { root, build };
}

test('a noisy durable mapper cannot corrupt the admission reply', (t) => {
  const { root, build } = buildApp(
    t,
    {
      id: 'noisy-cli',
      main: './cli.js',
      durable: 'gate',
      workflows: { gate: { steps: [{ kind: 'signal', id: 'release' }] } },
    },
    `console.log('loading');
     export function main() {}
     export function toDurableInput(args) {
       if (!Object.isFrozen(args)) throw new Error('mutable argv');
       console.log('mapping');
       setImmediate(() => console.log('done'));
       return args;
     }`,
  );
  assert.equal(build.status, 0, build.stderr);
  const reply = spawnSync(
    process.execPath,
    [join(root, 'worker.cjs'), 'prepare'],
    {
      input: JSON.stringify({ name: 'check', args: ['--value', 'two words'] }),
      encoding: 'utf8',
    },
  );
  assert.equal(reply.status, 0, reply.stderr);
  const request = JSON.parse(reply.stdout);
  assert.deepEqual(request.input, ['--value', 'two words']);
  assert.equal(
    request.revisionId,
    readFileSync(join(root, 'revision'), 'utf8'),
  );
  assert.equal(reply.stderr, 'loading\nmapping\ndone\n');
});

test('a timed workflow cannot be packaged with only a child watchdog', (t) => {
  const { root, build } = buildApp(
    t,
    {
      id: 'timed',
      main: './cli.js',
      activities: { echo: { path: './cli.js' } },
      workflows: {
        bounded: {
          steps: [
            {
              id: 'check',
              kind: 'activity',
              activity: 'echo',
              input: { kind: 'workflow-input' },
              timeoutMs: 4000,
            },
          ],
        },
      },
    },
    'export function main() {} export function echo(value) { return value; }',
  );
  assert.equal(build.status, 1);
  assert.match(build.stderr, /Workflow bounded, step check: .*timeoutMs/);
  assert.equal(existsSync(join(root, 'worker.cjs')), false);
});

test('a direct writer cannot be packaged without its writer fence', (t) => {
  const { root, build } = buildApp(
    t,
    {
      id: 'fenced',
      main: './cli.js',
      activities: {
        save: { path: './cli.js', uncertainty: { writerGroup: 'pages' } },
      },
    },
    'export function main() {} export function save() {}',
  );
  assert.equal(build.status, 1);
  assert.match(build.stderr, /Activity save: .*uncertainty/);
  assert.equal(existsSync(join(root, 'worker.cjs')), false);
});

for (const [key, declaration] of Object.entries({
  schedules: {
    schedules: {
      daily: {
        cron: '0 0 * * *',
        workflow: 'gate',
        input: {},
        missed: 'latest',
        overlap: 'allow',
      },
    },
  },
  webhooks: { webhooks: { change: { workflow: 'gate' } } },
  mcp: {
    activities: { check: { path: './cli.js' } },
    mcp: {
      tools: {
        check: {
          description: 'Run the check.',
          inputSchema: { type: 'object' },
          activity: 'check',
        },
      },
    },
  },
  externalPackages: {
    // Not referenced by a workflow: still callable as a direct activity.
    activities: {
      check: {
        path: './cli.js',
        externalPackages: [{ name: 'semver', version: '7.7.2' }],
      },
    },
  },
})) {
  test(`reject ${key} before emitting a partial app`, (t) => {
    const { root, build } = buildApp(
      t,
      {
        id: 'unsupported',
        main: './cli.js',
        workflows: { gate: { steps: [{ kind: 'signal', id: 'release' }] } },
        ...declaration,
      },
      'export function main() {} export function check() {}',
    );
    assert.equal(build.status, 1);
    assert.match(
      build.stderr,
      new RegExp(`Rust resident does not support ${key}`),
    );
    for (const file of ['worker.cjs', 'revision', 'node.gz']) {
      assert.equal(existsSync(join(root, file)), false);
    }
  });
}
