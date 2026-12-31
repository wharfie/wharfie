/* eslint-env jest */

import { expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { removeOwnedTempRoot } from '../../run-jest.js';

const cli = fileURLToPath(new URL('../../../bin/wharfie', import.meta.url));
const binary = new URL(
  '../../../src/core/resources/builds/node-binary.js',
  import.meta.url,
);

it('retries a truncated or invalid index and exits cleanly even if the final error body never ends', () => {
  const root = mkdtempSync(join(tmpdir(), 'wharfie-package-download-'));
  try {
    const app = join(root, 'app');
    mkdirSync(app);
    writeFileSync(join(app, 'package.json'), '{"type":"module"}');
    writeFileSync(join(app, 'cli.js'), 'export function main() {}');
    writeFileSync(
      join(app, 'wharfie.app.js'),
      `export default {
        schemaVersion: 4,
        app: { id: 'download-proof' },
        cli: { entrypoint: { kind: 'node', path: './cli.js', export: 'main' } },
        targets: [{nodeVersion: '24.13.1', platform: 'linux', architecture: 'x64', libc: 'glibc'}],
      };`,
    );
    // A real subprocess exposes both uncaught exceptions and handles left
    // alive after a rejected build. Only redirect the HTTP transport and
    // shorten backoff; use the normal CLI, dependency graph and cleanup.
    const preload = join(root, 'index-server.mjs');
    writeFileSync(
      preload,
      `import http from 'node:http';
       import https from 'node:https';
       import { syncBuiltinESMExports } from 'node:module';
       import { once } from 'node:events';
       let attempts = 0;
       const server = http.createServer((req, res) => {
         attempts++;
         if (attempts === 1) {
           res.writeHead(200, { 'Content-Length': '100', Connection: 'close' });
           res.end('[');
         } else if (attempts === 2) {
           res.end('not JSON');
         } else {
           res.writeHead(503);
           res.write('<h1>Unavailable</h1>');
         }
       }).listen(0, '127.0.0.1');
       await once(server, 'listening');
       server.unref();
       https.get = (url, ...args) => {
         if (String(url) !== 'https://nodejs.org/dist/index.json') throw Error('Unexpected request');
         return http.get('http://127.0.0.1:' + server.address().port, ...args);
       };
       syncBuiltinESMExports();
       const { default: NodeBinary } = await import(${JSON.stringify(binary.href)});
       const reconcile = NodeBinary.prototype.reconcile;
       NodeBinary.prototype.reconcile = function () {
         this._MAX_RETRY_TIMEOUT_SECONDS = 0;
         return reconcile.call(this);
       };`,
    );
    const result = spawnSync(
      process.execPath,
      ['--import', preload, cli, 'app', 'package', '.'],
      {
        cwd: app,
        env: { HOME: root, TMPDIR: root, PATH: process.env.PATH },
        encoding: 'utf8',
        timeout: 30_000,
        killSignal: 'SIGKILL',
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/503.*index\.json/);
    for (const directory of ['dist', '.wharfie/revision-snapshots']) {
      const location = join(app, directory);
      if (existsSync(location)) expect(readdirSync(location)).toEqual([]);
    }
  } finally {
    removeOwnedTempRoot(root, { force: true, recursive: true });
  }
}, 40_000);
