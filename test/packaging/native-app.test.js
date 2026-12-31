import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  compileApplicationRevision,
  prepareApplicationRevision,
} from '../../src/packaging/revision/compile-application-revision.js';
import { loadApp } from '../../src/packaging/revision/load-app.js';
import { packageLocalApp } from '../../src/packaging/application/local-app.js';
import { createHostImage } from '../helpers/native-program.js';

const TARGET = {
  platform: process.platform,
  architecture: process.arch,
  ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
};

/** @returns {any} - Valid native application with a mixed workflow. */
function createManifest() {
  return {
    kind: 'wharfie.native-app',
    schemaVersion: 1,
    app: { id: 'native-example' },
    target: { ...TARGET },
    cli: {
      entrypoint: { kind: 'native', path: './bin/program' },
      durable: { workflow: 'finish' },
    },
    activities: {
      finish: {
        entrypoint: { kind: 'node', path: './finish.ts', export: 'finish' },
      },
    },
    workflows: {
      finish: {
        steps: [
          {
            id: 'finish',
            kind: 'activity',
            activity: 'finish',
            input: { kind: 'workflow-input' },
          },
        ],
      },
    },
  };
}

describe('wharfie.app.json', () => {
  /** @type {string} */
  let root;
  /** @type {string} */
  let dir;
  /** @type {string} */
  let runtimeRoot;

  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'wharfie-native-app-')),
    );
    dir = path.join(root, 'app');
    runtimeRoot = path.join(root, 'runtime');
    await fs.mkdir(path.join(dir, 'bin'), { recursive: true });
    await fs.mkdir(runtimeRoot);
    await Promise.all([
      fs.writeFile(path.join(runtimeRoot, 'package.json'), '{}'),
      write('bin/program', createHostImage(), 0o755),
      write(
        'finish.ts',
        "import { label } from './label.ts';\nexport const finish = (input: object) => ({ label, input });\n",
      ),
      write('label.ts', "export const label: string = 'done';\n"),
    ]);
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  /**
   * @param {string} name - App-relative file.
   * @param {string | Uint8Array} contents - File contents.
   * @param {number} [mode] - Permissions.
   */
  async function write(name, contents, mode = 0o644) {
    await fs.writeFile(path.join(dir, name), contents);
    await fs.chmod(path.join(dir, name), mode);
  }

  /** @param {(manifest: any) => void} [change] - Edit to the valid manifest. */
  async function load(change = () => {}) {
    const manifest = createManifest();
    change(manifest);
    await write('wharfie.app.json', JSON.stringify(manifest));
    return await loadApp({ dir });
  }

  /** @param {(manifest: any) => void} [change] - Edit to the valid manifest. */
  async function revise(change) {
    return await compileApplicationRevision({
      ...(await load(change)),
      runtimeRoot,
    });
  }

  it('lowers native and Node entrypoints to an ordinary v4 manifest', async () => {
    const digest = createHash('sha256').update(createHostImage()).digest('hex');
    const { manifest } = await load();
    expect(manifest).toMatchObject({
      schemaVersion: 4,
      app: { id: 'native-example' },
      targets: [{ nodeVersion: process.versions.node, ...TARGET }],
      cli: {
        entrypoint: {
          kind: 'node',
          path: `wharfie-native/cli-${digest}.mjs`,
          export: 'main',
        },
        durable: { workflow: 'finish', export: 'map' },
      },
      activities: {
        finish: {
          entrypoint: { kind: 'node', path: 'finish.ts', export: 'finish' },
        },
      },
    });
    expect(manifest).not.toHaveProperty('kind');
  });

  it('seals only declared inputs and leaves the application untouched', async () => {
    await fs.mkdir(path.join(dir, 'target'));
    await write('target/unrelated', 'compiler output');
    await fs.symlink('./missing', path.join(dir, 'target', 'link'));
    const app = await load();
    const before = (await fs.readdir(dir, { recursive: true })).sort();
    const prepared = await prepareApplicationRevision({ ...app, runtimeRoot });
    try {
      const names = await fs.readdir(prepared.appDir, { recursive: true });
      expect(names).toEqual(
        expect.arrayContaining(['finish.ts', 'label.ts', 'package.json']),
      );
      expect(names.join('\n')).not.toMatch(/target|program$/mu);
      for (const name of names.filter((value) => /\.m?[jt]s$/u.test(value))) {
        const source = await fs.readFile(
          path.join(prepared.appDir, name),
          'utf8',
        );
        expect(source).not.toContain(root);
      }
    } finally {
      await prepared.cleanup();
    }
    expect((await fs.readdir(dir, { recursive: true })).sort()).toEqual(before);
  });

  it('binds program and module bytes to the revision', async () => {
    const original = await revise();
    await write('unrelated.txt', 'not an input');
    expect((await revise()).revisionId).toBe(original.revisionId);

    await write('label.ts', "export const label: string = 'changed';\n");
    const module = await revise();
    expect(module.revisionId).not.toBe(original.revisionId);
    expect(module.contract).toEqual(original.contract);

    await write('bin/program', createHostImage('rebuilt'), 0o755);
    const program = await revise();
    expect(program.revisionId).not.toBe(module.revisionId);
    expect(program.contract).not.toEqual(module.contract);
  });

  it('uses the bytes admitted with the manifest, not a later rebuild', async () => {
    const app = await load();
    const expected = await compileApplicationRevision({ ...app, runtimeRoot });
    await write('bin/program', createHostImage('rebuilt later'), 0o755);
    await write('label.ts', 'throw new Error("replaced later");\n');
    const actual = await compileApplicationRevision({ ...app, runtimeRoot });
    expect(actual.revisionId).toBe(expected.revisionId);
  });

  it('never runs application code while loading or compiling', async () => {
    const marker = path.join(root, 'ran');
    const effect = `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ran');\n`;
    await write('label.ts', `${effect}export const label = 'done';\n`);
    await revise();
    await expect(fs.access(marker)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(
    /** @type {[string, (manifest: any) => void, string][]} */ ([
      ['another kind', (m) => (m.kind = 'other'), 'must declare kind'],
      ['another version', (m) => (m.schemaVersion = 4), 'must declare kind'],
      [
        'an unknown field',
        (m) => (m.environment = {}),
        'wharfie.app.json.environment is not supported',
      ],
      [
        'v4 targets',
        (m) => (m.targets = [m.target]),
        'wharfie.app.json.targets is not supported',
      ],
      ['no target', (m) => delete m.target, 'target must be an object'],
      [
        'another platform',
        (m) => (m.target = { platform: 'win32', architecture: 'x64' }),
        'target must match this host',
      ],
      [
        'another architecture',
        (m) => (m.target.architecture = 'riscv64'),
        'target must match this host',
      ],
      [
        'another libc',
        (m) => (m.target.libc = 'musl'),
        'target must match this host',
      ],
      [
        'an unknown target field',
        (m) => (m.target.nodeVersion = '24.13.1'),
        'target.nodeVersion is not supported',
      ],
      ['no CLI', (m) => delete m.cli, 'cli must be an object'],
      [
        'an unknown entrypoint kind',
        (m) => (m.cli.entrypoint.kind = 'python'),
        "cli.entrypoint.kind must be 'native' or 'node'",
      ],
      [
        'a native export',
        (m) => (m.cli.entrypoint.export = 'main'),
        'cli.entrypoint.export is not supported',
      ],
      [
        'a native durable export',
        (m) => (m.cli.durable.export = 'map'),
        'cli.durable.export is not supported',
      ],
      [
        'an npm dependency',
        (m) => (m.activities.finish.externalPackages = []),
        'activities.finish.externalPackages is not supported',
      ],
      [
        'an undeclared durable workflow',
        (m) => (m.cli.durable.workflow = 'missing'),
        'cli.durable.workflow must reference a workflow',
      ],
      [
        'no native program',
        (m) => {
          m.cli = {
            entrypoint: { ...m.activities.finish.entrypoint },
          };
        },
        'must use at least one native program',
      ],
      ...['program', '/bin/program', './../program', './bin//program'].map(
        (value) =>
          /** @type {[string, (manifest: any) => void, string]} */ ([
            `the path ${value}`,
            (m) => (m.cli.entrypoint.path = value),
            "cli.entrypoint.path must be a canonical './'-prefixed",
          ]),
      ),
      [
        'a missing program',
        (m) => (m.cli.entrypoint.path = './bin/missing'),
        'must name an existing regular file',
      ],
      [
        'a directory',
        (m) => (m.cli.entrypoint.path = './bin'),
        'must name an existing regular file',
      ],
      [
        'a program declared as a module',
        (m) => (m.activities.finish.entrypoint.path = './bin/program'),
        'must be a JS or TS module',
      ],
    ]),
  )('refuses %s', async (_name, change, message) => {
    await expect(load(change)).rejects.toThrow(message);
  });

  it('refuses repeated keys and malformed manifests', async () => {
    const text = JSON.stringify(createManifest());
    for (const [contents, reason] of [
      [
        text.replace('"app":', '"app":{"id":"first"},"app":'),
        'Look for a repeated key',
      ],
      [
        text.replace('"cli":', '"\\u0063li":{},"cli":'),
        'Look for a repeated key',
      ],
      [`${text}{}`, 'after JSON at position'],
      ['{\n  "kind": "wharfie.native-app",\n}', 'line 3 column 1'],
    ]) {
      await write('wharfie.app.json', contents);
      await expect(loadApp({ dir })).rejects.toThrow(
        /^wharfie\.app\.json must be one strict UTF-8 JSON value\. /u,
      );
      await expect(loadApp({ dir })).rejects.toThrow(reason);
    }
    await write('wharfie.app.json', ' '.repeat(1024 * 1024 + 1));
    await expect(loadApp({ dir })).rejects.toThrow('exceeds 1 MiB');
  });

  it('refuses symbolic links in every position', async () => {
    const outside = path.join(root, 'outside');
    await fs.mkdir(outside);
    await fs.copyFile(
      path.join(dir, 'bin/program'),
      path.join(outside, 'program'),
    );
    await fs.symlink(
      path.join(outside, 'program'),
      path.join(dir, 'bin/linked'),
    );
    await fs.symlink(outside, path.join(dir, 'linked'));
    for (const target of ['./bin/linked', './linked/program']) {
      await expect(
        load((m) => (m.cli.entrypoint.path = target)),
      ).rejects.toThrow('without symbolic links');
    }
    await fs.rename(
      path.join(dir, 'wharfie.app.json'),
      path.join(outside, 'wharfie.app.json'),
    );
    await fs.symlink(
      path.join(outside, 'wharfie.app.json'),
      path.join(dir, 'wharfie.app.json'),
    );
    await expect(loadApp({ dir })).rejects.toThrow('without symbolic links');
  });

  it('refuses modules that leave the application or its sources', async () => {
    await fs.writeFile(
      path.join(root, 'outside.ts'),
      'export const label = 1;',
    );
    await fs.mkdir(path.join(dir, 'dist'));
    await fs.mkdir(path.join(dir, 'node_modules/package'), { recursive: true });
    await write('dist/label.ts', 'export const label = 1;');
    await write('node_modules/package/index.js', 'export const label = 1;');
    for (const specifier of ['../outside.ts', './dist/label.ts', 'package']) {
      await write(
        'finish.ts',
        `export { label as finish } from '${specifier}';\n`,
      );
      await expect(load()).rejects.toThrow('can import only its own source');
    }
    await write('finish.ts', "export { finish } from './missing.ts';\n");
    await expect(load()).rejects.toThrow('closed module graph');
  });

  it('refuses unusable programs', async () => {
    await write('bin/program', createHostImage(), 0o644);
    await expect(load()).rejects.toThrow('must be executable');
    await write('bin/program', '#!/bin/sh\nexit 0\n', 0o755);
    await expect(load()).rejects.toThrow('must be a compiled');
  });

  it('bounds each program and the total embedded size', async () => {
    const program = path.join(dir, 'bin/program');
    await fs.truncate(program, 16 * 1024 * 1024 + 1);
    await expect(load()).rejects.toThrow('exceeds 16 MiB');
    await fs.truncate(program, 16 * 1024 * 1024);
    await load();
    // Every activity carries its own copy, even of one shared program.
    await expect(
      load((m) => {
        for (let index = 0; index < 4; index += 1) {
          m.activities[`copy-${index}`] = {
            entrypoint: { kind: 'native', path: './bin/program' },
          };
        }
      }),
    ).rejects.toThrow('inputs exceed 64 MiB');
  });

  it('packages only for the host and never as a deployment payload', async () => {
    await load();
    await expect(
      packageLocalApp({
        dir,
        targetOverrides: [{ nodeVersion: process.versions.node, ...TARGET }],
      }),
    ).rejects.toThrow('--self-deployable is not supported');
    await expect(
      packageLocalApp({ dir, targetFilters: ['win32-x64'] }),
    ).rejects.toThrow("Unknown target 'win32-x64'");
  });

  it('loads the documented manifest', async () => {
    const guide = await fs.readFile(
      fileURLToPath(
        new URL('../../docs/guides/native-applications.md', import.meta.url),
      ),
      'utf8',
    );
    const [, example] =
      /```json\n(\{\n {2}"kind"[\s\S]*?\n\})\n```/u.exec(guide) ?? [];
    const manifest = JSON.parse(example);
    manifest.target = TARGET;
    await fs.mkdir(path.join(dir, 'build'));
    await write('build/label-maker', createHostImage(), 0o755);
    await write('wharfie.app.json', JSON.stringify(manifest));
    await expect(loadApp({ dir })).resolves.toMatchObject({
      manifest: { app: { id: 'label-maker' } },
    });
  });
});

describe('JavaScript applications', () => {
  /** @type {string} */
  let root;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'wharfie-v4-identity-'));
    await fs.mkdir(path.join(root, 'app'));
    await fs.mkdir(path.join(root, 'runtime'));
    for (const [name, contents] of [
      ['runtime/package.json', '{}'],
      ['app/package.json', '{"type":"module"}\n'],
      ['app/cli.js', 'export function main() {}\n'],
      [
        'app/wharfie.app.js',
        "export default { schemaVersion: 4, app: { id: 'pinned' }, cli: { entrypoint: { kind: 'node', path: './cli.js', export: 'main' } } };\n",
      ],
    ]) {
      await fs.writeFile(path.join(root, name), contents);
    }
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  /** @returns {Promise<string>} - Revision with the runtime held constant. */
  async function revise() {
    const app = await loadApp({ dir: path.join(root, 'app') });
    const revision = await compileApplicationRevision({
      ...app,
      runtimeRoot: path.join(root, 'runtime'),
    });
    return revision.revisionId;
  }

  it('keep the revision they had before native applications', async () => {
    await expect(revise()).resolves.toBe(
      'wrv1_t1FAt5ytIO7h_PWfax6Nf6RN2BMGFa37XlVgeBPOtVE',
    );
  });

  it('keep an unrelated wharfie.app.json as an ordinary source file', async () => {
    const file = path.join(root, 'app/wharfie.app.json');
    await fs.writeFile(file, '{"kind":"notes"}\n');
    await expect(revise()).resolves.toBe(
      'wrv1_hURQ4e2D_kUgGCxR1cqAUBQrv7Pobv33tn9u5KoXfmk',
    );
    await fs.writeFile(file, 'not JSON');
    await expect(revise()).resolves.toMatch(/^wrv1_/u);
  });

  it('refuse a second manifest for a native application', async () => {
    await fs.writeFile(
      path.join(root, 'app/wharfie.app.json'),
      '{"kind":"wharfie.native-app"}',
    );
    await expect(revise()).rejects.toThrow(
      'Keep only one application manifest',
    );
  });
});
