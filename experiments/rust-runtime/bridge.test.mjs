import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('a noisy durable mapper cannot corrupt the admission reply', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'wharfie-bridge-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = join(root, 'app');
  mkdirSync(app);
  writeFileSync(
    join(app, 'wharfie.app.js'),
    `import { defineApp } from '@wharfie/wharfie/app';
     export default defineApp({
       id: 'noisy-cli', main: './cli.js', durable: 'gate',
       workflows: { gate: { steps: [{ kind: 'signal', id: 'release' }] } },
     });`,
  );
  writeFileSync(
    join(app, 'cli.js'),
    `console.log('loading');
     export function main() {}
     export function toDurableInput(args) {
       if (!Object.isFrozen(args)) throw new Error('mutable argv');
       console.log('mapping');
       setImmediate(() => console.log('done'));
       return args;
     }`,
  );
  const build = spawnSync(process.execPath, ['prepare.mjs', app], {
    cwd: import.meta.dirname,
    env: { ...process.env, OUT_DIR: root },
    encoding: 'utf8',
  });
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
