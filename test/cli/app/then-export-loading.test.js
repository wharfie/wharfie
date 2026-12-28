/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { afterEach, describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { importModuleNamespace } from '../../../src/core/lib/module-namespace.js';
import { prepareInputs } from '../../../src/cli/app/package-inputs/prepare.js';
import { createProject } from '../../helpers/package-inputs-project.js';
import ActorSystem from '../../../src/core/resources/builds/actor-system.js';
import SeaBuild from '../../../src/core/resources/builds/sea-build.js';
import { invokeManifestActivity } from '../../../src/core/runtime/app-runs.js';
import { projectVerifiedDurableCliInput } from '../../../src/core/runtime/operator/durable-workflow-start-command.js';
import {
  loadPreparedDurableCliModule,
  loadPreparedDurableExecution,
} from '../../../src/cli/app/load-durable-execution.js';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const binPath = path.join(repoRoot, 'bin', 'wharfie');

/** @type {string[]} */
const temporaryDirectories = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map(async (directory) => {
      await fsp.rm(directory, { force: true, recursive: true }).catch(() => {});
    }),
  );
});

/** @param {string} prefix */
async function makeTempDir(prefix) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(dir);
  return dir;
}

/**
 * @param {string} appDir
 * @param {string} file
 * @param {string} source
 * @param {string} durableExport
 * @param {string} activityExport
 */
async function writeSourceApp(
  appDir,
  file,
  source,
  durableExport,
  activityExport,
) {
  const scope = path.join(appDir, 'node_modules', '@wharfie');
  await fsp.mkdir(scope, { recursive: true });
  await fsp.symlink(repoRoot, path.join(scope, 'wharfie'), 'dir');
  await fsp.writeFile(
    path.join(appDir, 'package.json'),
    JSON.stringify({ name: 'cli-then', type: 'module' }),
  );
  await fsp.writeFile(
    path.join(appDir, 'shared.cjs'),
    'exports.then = async () => {};\n',
  );
  await fsp.writeFile(path.join(appDir, file), source);
  await fsp.writeFile(
    path.join(appDir, 'wharfie.app.js'),
    `export async function then() {}
export default {
  schemaVersion: 4,
  app: { id: 'cli-then' },
  cli: {
    entrypoint: { kind: 'node', path: './${file}', export: 'main' },
    durable: { workflow: 'task', export: '${durableExport}' },
  },
  activities: {
    task: { entrypoint: { kind: 'node', path: './${file}', export: '${activityExport}' } },
  },
  workflows: {
    task: {
      steps: [
        { id: 'task', kind: 'activity', activity: 'task', input: { kind: 'workflow-input' } },
      ],
    },
  },
};`,
  );
}

/**
 * Bundle the generated loader once, then run each dispatch in a fresh process
 * so a hang or silent exit 0 is observable.
 * @param {{ entrypointPath: string, exportName: string, durableExportName?: string }} options - Bundle options.
 */
async function bundlePackagedEntry(options) {
  const workDir = await makeTempDir('wharfie-then-bundle-');
  const system = new ActorSystem({
    name: 'then-demo',
    properties: {
      cli: {
        entrypoint: options.entrypointPath,
        export: options.exportName,
      },
      targets: [
        {
          nodeVersion: process.versions.node,
          platform: process.platform,
          architecture: process.arch,
          ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
        },
      ],
    },
  });
  const seaBuild = system
    .getResources()
    .find((resource) => resource instanceof SeaBuild);
  if (!seaBuild) throw new Error('Expected SeaBuild resource');
  const entryCode = String(seaBuild.get('entryCode'));

  // Extract the generated loadDeveloperCliModule binding and bundle it with
  // real packaged-app-entry.js and durable projection code, matching SeaBuild.
  const loaderMatch = entryCode.match(
    /const loadDeveloperCliModule =[\s\S]*?;/u,
  );
  if (!loaderMatch) {
    throw new Error('Expected loadDeveloperCliModule declaration in entryCode');
  }
  const harnessCode = `
    import { runPackagedApp } from './builds/packaged-app-entry.js';
    import { createPackagedInputsCommand } from './builds/actor-system-cli/control_cmds/inputs.js';
    import { projectVerifiedDurableCliInput } from '../runtime/operator/durable-workflow-start-command.js';
    ${loaderMatch[0]}
    runPackagedApp({
      loadDeveloperCliModule,
      cliExportName: ${JSON.stringify(options.exportName)},
      runtimeModules: {
        operatorCli: async (opArgv, context) => {
          if (opArgv[2] === 'inputs') {
            await createPackagedInputsCommand({
              loadCliModule: context.loadDeveloperCliModule,
            }).parseAsync(opArgv.slice(3), { from: 'user' });
            return;
          }
          if (opArgv[2] === 'check-lazy') {
            console.log('lazy');
            return;
          }
          const projected = await projectVerifiedDurableCliInput({
            execution: { kind: 'embedded', manifest: {}, embeddedRevision: {} },
            moduleLike: await context.loadDeveloperCliModule(),
            exportName: ${JSON.stringify(options.durableExportName || 'toDurableInput')},
            appArgs: opArgv.slice(3),
          });
          console.log(JSON.stringify(projected));
        },
      },
    }).catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  `;
  await seaBuild.esbuild(workDir, harnessCode);
  return (/** @type {string[]} */ ...args) => {
    const result = spawnSync(process.execPath, ['esbundle.js', ...args], {
      cwd: workDir,
      encoding: 'utf8',
      timeout: 30_000,
      killSignal: 'SIGKILL',
      env: {
        PATH: process.env.PATH,
        HOME: workDir,
        CONFIG_DIR: path.join(workDir, 'config'),
        WHARFIE_DATA_ROOT: path.join(workDir, 'data'),
      },
    });
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    return result.stdout;
  };
}

describe('modules that export then load without hanging or silent exit', () => {
  it.each([
    [
      'ESM entry receiving its original namespace as this on the next microtask',
      'cli.js',
      `import * as self from './cli.js';
let phase = 0;
queueMicrotask(() => { phase++; queueMicrotask(() => phase++); });
export function main(argv) {
  if (this !== self) throw new Error('CLI namespace changed');
  if (phase !== 1) throw new Error('CLI dispatch phase: ' + phase);
  console.log('OUT:' + argv[2]);
}
export function toDurableInput(args) { return { name: args[0] }; }`,
      'main',
      'toDurableInput',
    ],
    [
      'CJS entry with an __esModule getter and default export',
      'cli.cjs',
      `Object.defineProperty(exports, '__esModule', { get: () => true });
exports.default = (argv) => console.log('OUT:' + argv[2]);
exports.toDurableInput = (args) => ({ name: args[0] });`,
      'default',
      'toDurableInput',
    ],
    [
      'CJS entry exporting a function marked __esModule',
      'cli.cjs',
      `const main = (argv) => console.log('OUT:' + argv[2]);
main.__esModule = true;
main.main = main;
main.toDurableInput = (args) => ({ name: args[0] });
module.exports = main;`,
      'main',
      'toDurableInput',
    ],
    [
      'CJS entry with a proxy-provided then',
      'cli.cjs',
      `exports.__esModule = true;
exports.main = (argv) => console.log('OUT:' + argv[2]);
exports.toDurableInput = (args) => ({ name: args[0] });
module.exports = new Proxy(exports, {
  get(target, key) { return key === 'then' ? () => console.log('then called') : target[key]; },
});`,
      'main',
      'toDurableInput',
    ],
    [
      'ESM entry exporting async function then',
      'cli.js',
      `export function toDurableInput(args) { return { name: args[0] }; }
export async function then(input) { return 'Label: ' + input.name; }
export function main(argv = process.argv) { process.stdout.write('OUT:' + argv.slice(2).join(' ') + '\\n'); }
`,
      'main',
      'toDurableInput',
    ],
    [
      'ESM entry re-exporting a CJS module with exports.then',
      'cli.js',
      `export * from './shared.cjs';
export function toDurableInput(args) { return { name: args[0] }; }
export function main(argv = process.argv) { process.stdout.write('OUT:' + argv.slice(2).join(' ') + '\\n'); }
`,
      'main',
      'toDurableInput',
    ],
    [
      'CJS entry with exports.then',
      'cli.cjs',
      `exports.toDurableInput = (args) => ({ name: args[0] });
exports.then = async (input) => 'Label: ' + input.name;
exports.main = (argv = process.argv) => { process.stdout.write('OUT:' + argv.slice(2).join(' ') + '\\n'); };
`,
      'main',
      'toDurableInput',
    ],
    [
      'CJS entry with a then getter that must not be read',
      'cli.cjs',
      `module.exports = {
  toDurableInput(args) { return { name: args[0] }; },
  get then() { throw new Error('then read'); },
  main(argv = process.argv) { process.stdout.write('OUT:' + argv.slice(2).join(' ') + '\\n'); },
};
`,
      'main',
      'toDurableInput',
    ],
    [
      'ESM entry whose CLI export itself is named then',
      'cli.js',
      `export function then(argv = process.argv) { process.stdout.write('OUT:' + argv.slice(2).join(' ') + '\\n'); }
export function toDurableInput(args) { return { name: args[0] }; }
`,
      'then',
      'toDurableInput',
    ],
    [
      'ESM entry whose durable adapter itself is named then',
      'cli.js',
      `export function main(argv = process.argv) { process.stdout.write('OUT:' + argv.slice(2).join(' ') + '\\n'); }
export function then(args) { return { name: args[0] }; }
`,
      'main',
      'then',
    ],
    [
      'CJS entry with default function export and .then property',
      'cli.cjs',
      `function main(argv = process.argv) { process.stdout.write('OUT:' + argv.slice(2).join(' ') + '\\n'); }
main.then = () => {};
main.toDurableInput = (args) => ({ name: args[0] });
module.exports = main;
`,
      'default',
      'toDurableInput',
    ],
    [
      'CJS entry exporting an instance with prototype methods',
      'cli.cjs',
      `class App {
  main(argv = process.argv) { process.stdout.write('OUT:' + argv.slice(2).join(' ') + '\\n'); }
  toDurableInput(args) { return { name: args[0] }; }
}
module.exports = new App();
`,
      'main',
      'toDurableInput',
    ],
  ])(
    'runs packaged CLI and durable projection cleanly for %s',
    async (_label, entryFile, source, exportName, durableExportName) => {
      const appDir = await makeTempDir('wharfie-then-pkg-');
      await fsp.writeFile(
        path.join(appDir, 'package.json'),
        JSON.stringify({ name: 'then-demo', type: 'module' }),
      );
      await fsp.writeFile(
        path.join(appDir, 'shared.cjs'),
        'exports.then = async () => {};\nexports.other = 1;\n',
      );
      await fsp.writeFile(path.join(appDir, entryFile), source);
      const entrypointPath = path.join(appDir, entryFile);

      const run = await bundlePackagedEntry({
        entrypointPath,
        exportName,
        durableExportName,
      });
      expect(run('Ada')).toBe('OUT:Ada\n');
      expect(JSON.parse(run('wharfie', 'project', 'Ada'))).toEqual({
        name: 'Ada',
      });
    },
    90_000,
  );

  it('keeps packaged developer CLI loading lazy for operator commands', async () => {
    const appDir = await makeTempDir('wharfie-then-lazy-');
    await fsp.writeFile(
      path.join(appDir, 'package.json'),
      JSON.stringify({ name: 'lazy-demo', type: 'module' }),
    );
    const entrypointPath = path.join(appDir, 'cli.js');
    await fsp.writeFile(
      entrypointPath,
      `process.stdout.write('EAGER_EVAL\\n');
export async function then() {}
export function main() { process.stdout.write('RAN_MAIN\\n'); }
`,
    );

    const run = await bundlePackagedEntry({
      entrypointPath,
      exportName: 'main',
    });
    expect(run('wharfie', 'check-lazy')).toBe('lazy\n');
  }, 60_000);

  it('inspects a prepared app through the packaged loader before invoking its then export', async () => {
    const project = createProject();
    try {
      project.write(
        'src/cli.ts',
        `console.log('loaded');
         export function then(argv) { console.log(argv[2]); }
         export function project(args) { return { name: args[0] }; }
         export function work(input) { return input.name; }`,
      );
      const entrypoint = { kind: 'node', path: './src/cli.ts' };
      project.declaration.app = {
        schemaVersion: 4,
        app: { id: 'prepared' },
        cli: {
          entrypoint: { ...entrypoint, export: 'then' },
          durable: { workflow: 'task', export: 'project' },
        },
        activities: {
          task: { entrypoint: { ...entrypoint, export: 'work' } },
        },
        workflows: {
          task: {
            steps: [
              {
                id: 'task',
                kind: 'activity',
                activity: 'task',
                input: { kind: 'workflow-input' },
              },
            ],
          },
        },
      };
      project.declaration.assets = {};
      project.save();
      const receipt = await prepareInputs(project.dir, 'prepared');
      const run = await bundlePackagedEntry({
        entrypointPath: path.join(project.dir, 'prepared/cli.cjs'),
        exportName: 'main',
      });
      const output = run('wharfie', 'inputs', '--no-pretty');
      expect(JSON.parse(output)).toMatchObject({
        appId: 'prepared',
        embedded: receipt.embedded,
      });
      expect(output).not.toContain(project.root);
      expect(run('Ada')).toBe('loaded\nAda\n');
      expect(run('wharfie', 'project', 'Ada')).toBe('loaded\n{"name":"Ada"}\n');
    } finally {
      project.remove();
    }
  }, 60_000);

  it.each([
    [
      'CJS default activity with its own then method',
      'cli.cjs',
      `module.exports = (input) => 'Work: ' + input.name;
module.exports.toDurableInput = (args) => ({ name: args[0] });
module.exports.main = () => {};
module.exports.then = () => { throw new Error('then called'); };`,
      'toDurableInput',
      'default',
      'Work: Ada',
    ],
    [
      'ESM CLI sharing module state with the activity named then',
      'cli.js',
      `let projected = false;
export function toDurableInput(args) { projected = true; return { name: args[0] }; }
export async function then(input) {
  if (!projected) throw new Error('Activity module evaluated twice');
  return 'Label: ' + input.name;
}
export function main() {}`,
      'toDurableInput',
      'then',
      'Label: Ada',
    ],
    [
      'ESM CLI re-exporting CJS exports.then',
      'cli.js',
      `export * from './shared.cjs';
export function toDurableInput(args) { return { name: args[0] }; }
export async function work(input) { return 'Work: ' + input.name; }
export function main(argv = process.argv) { process.stdout.write(argv.slice(2).join(' ') + '\\n'); }
`,
      'toDurableInput',
      'work',
      'Work: Ada',
    ],
    [
      'ESM CLI whose durable adapter is named then',
      'cli.js',
      `export function then(args) { return { name: args[0] }; }
export async function work(input) { return 'Work: ' + input.name; }
export function main(argv = process.argv) { process.stdout.write(argv.slice(2).join(' ') + '\\n'); }
`,
      'then',
      'work',
      'Work: Ada',
    ],
    [
      'CJS CLI with exports.then',
      'cli.cjs',
      `exports.toDurableInput = (args) => ({ name: args[0] });
exports.then = async (input) => 'Label: ' + input.name;
exports.main = (argv = process.argv) => { process.stdout.write(argv.slice(2).join(' ') + '\\n'); };
`,
      'toDurableInput',
      'then',
      'Label: Ada',
    ],
  ])(
    'loads source durable CLI and invokes source activity for %s',
    async (_label, file, source, durableExport, activityExport, expected) => {
      const appDir = await makeTempDir('wharfie-then-src-');
      await writeSourceApp(appDir, file, source, durableExport, activityExport);

      const loaded = await loadPreparedDurableExecution({
        dir: appDir,
        workflow: 'task',
      });
      try {
        const projected = await projectVerifiedDurableCliInput({
          execution: loaded.execution,
          moduleLike: await loadPreparedDurableCliModule(loaded.execution),
          exportName: durableExport,
          appArgs: ['Ada'],
        });
        expect(projected).toEqual({ name: 'Ada' });

        const result = await invokeManifestActivity({
          activityName: 'task',
          input: projected,
          execution: loaded.execution,
        });
        expect(result).toBe(expected);
      } finally {
        await loaded.cleanup?.();
      }
    },
    90_000,
  );

  it('runs source CLI commands without silent exit 0 when entry or manifest exports then', async () => {
    const root = await makeTempDir('wharfie-then-cli-');
    const appDir = path.join(root, 'app');
    await writeSourceApp(
      appDir,
      'cli.js',
      `export * from './shared.cjs';
export function toDurableInput(args) { return { name: args[0] }; }
export async function work(input) { return 'Label: ' + input.name; }
export function main() {}`,
      'toDurableInput',
      'work',
    );

    const run = (/** @type {string[]} */ ...args) => {
      const result = spawnSync(process.execPath, [binPath, ...args], {
        cwd: appDir,
        encoding: 'utf8',
        timeout: 60_000,
        killSignal: 'SIGKILL',
        env: {
          PATH: process.env.PATH,
          HOME: path.join(root, 'home'),
          CONFIG_DIR: path.join(root, 'config'),
          WHARFIE_DATA_ROOT: path.join(root, 'data'),
        },
      });
      expect(result.error).toBeUndefined();
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      return JSON.parse(result.stdout);
    };
    expect(run('app', 'manifest').app.id).toBe('cli-then');
    expect(run('app', 'run', 'task', '--input', '{"name":"Ada"}')).toBe(
      'Label: Ada',
    );
    expect(
      run('ops', 'start', '--idempotency-key', 'key-1', '--json', '--', 'Ada'),
    ).toMatchObject({
      appId: 'cli-then',
      workflowId: 'task',
    });
  }, 210_000);

  it('only loads local source modules', async () => {
    await expect(
      importModuleNamespace('https://example.com/mod.js'),
    ).rejects.toThrow(/requires a file: URL/);
  });
});
