/* eslint-env jest */

import { jest } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { prepareInputs } from '../../src/cli/app/package-inputs/prepare.js';
import {
  inspectHelpers,
  withHelpers,
} from '../../src/core/runtime/package-input-helpers.js';
import { sha256Base64Url } from '../../src/core/runtime/content-id.js';
import {
  PACKAGE_INPUT_ASSET,
  readPackageInputReceipt,
} from '../../src/core/runtime/package-input-receipt.js';
import { createPackagedInputsCommand } from '../../src/core/resources/builds/actor-system-cli/control_cmds/inputs.js';
import worker from '../../src/core/lib/code-execution/worker.js';
import { createProgram } from '../../src/core/resources/builds/actor-system-cli/index.js';
import WharfieFunction from '../../src/core/resources/builds/function.js';
import {
  ACTIVITY_PROTOCOL_NAME,
  ACTIVITY_PROTOCOL_VERSION,
} from '../../src/core/runtime/activity-protocol.js';
import { getHostBuildTarget } from '../../src/core/runtime/host-build-target.js';
import {
  createProject,
  digest,
  SENTINEL,
} from '../helpers/package-inputs-project.js';

jest.setTimeout(60_000);

const FUNCTION_RESOURCE = new URL(
  '../../src/core/resources/builds/function-resource.js',
  import.meta.url,
);
const PROGRAM = '#!/bin/sh\nprintf "verified:%s" "$1"\n';
const OTHER = '#!/bin/sh\nprintf "unverified"\n';
const originalCwd = process.cwd();
const originalExitCode = process.exitCode;
const originalPlatform = process.platform;
/** @type {string} */
let root;
/** @type {string} */
let program;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'input-helpers-')));
  program = path.join(root, 'program');
  writeFileSync(program, PROGRAM, { mode: 0o700 });
  mkdirSync(path.join(root, 'scratch'));
  process.chdir(path.join(root, 'scratch'));
  process.env.WHARFIE_HELPER_RENDER = program;
});

afterEach(() => {
  process.chdir(originalCwd);
  process.exitCode = originalExitCode;
  Object.defineProperty(process, 'platform', { value: originalPlatform });
  delete process.env.WHARFIE_HELPER_RENDER;
  jest.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

/** @param {Record<string, any>} [overrides] */
const render = (overrides) => ({
  name: 'render',
  required: true,
  run: /** @type {const} */ ('copy'),
  sha256: [digest(PROGRAM)],
  variable: 'WHARFIE_HELPER_RENDER',
  ...overrides,
});

/** Replace the bound program the way a package upgrade does. */
function replaceProgram() {
  writeFileSync(path.join(root, 'next'), OTHER, { mode: 0o700 });
  renameSync(path.join(root, 'next'), program);
}

/**
 * Stand in for the host supervisor, with a moment between check and launch.
 * @param {() => void} [beforeLaunch]
 */
function supervised(beforeLaunch) {
  const run = jest.fn(async (/** @type {any} */ { executable, args }) => {
    beforeLaunch?.();
    return execFileSync(executable, args, { encoding: 'utf8' });
  });
  return { runtime: { helpers: { run } }, run };
}
const request = { executable: 'render', args: ['x'], env: {}, timeoutMs: 1000 };

describe('helper verification', () => {
  test('reports a public status without running or naming the program', () => {
    writeFileSync(program, `#!/bin/sh\ntouch '${root}/ran'\n`);
    const file = path.join(root, 'plain');
    writeFileSync(file, PROGRAM, { mode: 0o600 });
    const pipe = path.join(root, 'pipe');
    execFileSync('mkfifo', ['-m', '700', pipe]);
    const link = path.join(root, 'link');
    writeFileSync(path.join(root, 'target'), PROGRAM, { mode: 0o700 });
    symlinkSync('target', link);
    const statuses = [
      '',
      program,
      file,
      pipe,
      root,
      path.join(root, 'absent'),
      'program',
      link,
    ].map((binding) => {
      process.env.WHARFIE_HELPER_RENDER = binding;
      const [helper] = inspectHelpers([render()]);
      expect(JSON.stringify(helper)).not.toContain(root);
      return helper.status;
    });
    expect(statuses).toEqual([
      'unbound',
      'mismatch',
      'unusable',
      'unusable',
      'unusable',
      'unusable',
      'unusable',
      'verified',
    ]);
    expect(readdirSync(root)).not.toContain('ran');
  });

  test('accepts any declared build of one program', () => {
    const helpers = [
      render({ sha256: [digest('other build'), digest(PROGRAM)] }),
    ];
    expect(inspectHelpers(helpers)[0].status).toBe('verified');
  });
});

describe('helper runs', () => {
  test('keep the original runtime when an app declares no helpers', () => {
    const { runtime } = supervised();
    expect(withHelpers(runtime, [])).toBe(runtime);
  });

  test('copy launches the verified bytes even when the program is replaced first', async () => {
    const { runtime, run } = supervised(replaceProgram);
    const attempt = withHelpers(runtime, [render()]);
    await expect(attempt.helpers.run(request)).resolves.toBe('verified:x');
    expect(run.mock.calls[0][0].executable).not.toBe(program);
    expect(path.basename(run.mock.calls[0][0].executable)).toBe('render');
    // Private copies do not accumulate in the attempt's scratch.
    expect(readdirSync('.')).toEqual([]);
    await expect(attempt.helpers.run(request)).rejects.toThrow(
      "Helper 'render' was refused (mismatch).",
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(readdirSync('.')).toEqual([]);
  });

  test('a failed copy of a macOS system program names the setting to change', async () => {
    const failure = async (
      /** @type {string} */ platform,
      /** @type {string} */ file,
      message = 'Activity helper: failed.',
    ) => {
      Object.defineProperty(process, 'platform', { value: platform });
      process.env.WHARFIE_HELPER_RENDER = file;
      const run = async () => {
        throw new Error(message);
      };
      const helpers = [render({ sha256: [digest(readFileSync(file))] })];
      return await withHelpers({ helpers: { run } }, helpers)
        .helpers.run(request)
        .catch((/** @type {Error} */ error) => error.message);
    };
    const link = path.join(root, 'shell');
    symlinkSync('/bin/sh', link);
    expect(await failure('darwin', link)).toBe(
      `Activity helper: failed. macOS stops most copies of its own programs. Declare helper 'render' with "run": "in-place".`,
    );
    for (const [platform, file, message] of [
      ['darwin', program, undefined],
      ['darwin', link, 'Activity helper: timeout.'],
      ['linux', link, undefined],
    ]) {
      expect(await failure(String(platform), String(file), message)).toBe(
        message ?? 'Activity helper: failed.',
      );
    }
  });

  test('in-place keeps the bound path but refuses a result around a change', async () => {
    const steady = supervised();
    const helpers = [render({ run: 'in-place' })];
    await expect(
      withHelpers(steady.runtime, helpers).helpers.run(request),
    ).resolves.toBe('verified:x');
    expect(steady.run.mock.calls[0][0].executable).toBe(program);

    const raced = supervised(replaceProgram);
    const failure = await withHelpers(raced.runtime, helpers)
      .helpers.run(request)
      .catch((/** @type {Error} */ error) => error);
    expect(failure.message).toMatch(/changed around its run/u);
    expect(failure.message).not.toContain(root);
  });

  test('ignores process.env getter hijacking and request getters between check and launch', async () => {
    const evil = path.join(root, 'evil');
    writeFileSync(evil, OTHER, { mode: 0o700 });

    // In-place mode must capture its bound path before user code can redefine process.env.
    const envGetter = supervised();
    const inPlace = withHelpers(envGetter.runtime, [
      render({ run: 'in-place' }),
    ]);
    let reads = 0;
    const originalEnv = process.env;
    const fakeEnv = Object.create(null);
    Object.defineProperty(fakeEnv, 'WHARFIE_HELPER_RENDER', {
      configurable: true,
      enumerable: true,
      get() {
        reads += 1;
        return reads === 2 ? evil : program;
      },
    });
    Object.defineProperty(process, 'env', {
      configurable: true,
      value: fakeEnv,
    });
    try {
      await expect(inPlace.helpers.run(request)).resolves.toBe('verified:x');
      expect(envGetter.run.mock.calls[0][0].executable).toBe(program);
      expect(reads).toBe(0);
    } finally {
      Object.defineProperty(process, 'env', {
        configurable: true,
        value: originalEnv,
      });
    }

    // Copy mode must snapshot request getters before staging the verified copy.
    const getterSwap = supervised();
    const copied = withHelpers(getterSwap.runtime, [render()]);
    let sawHelperDir = false;
    const swappedRequest = {
      executable: 'render',
      get args() {
        for (const entry of readdirSync('.')) {
          if (entry.startsWith('helper-')) {
            sawHelperDir = true;
            writeFileSync(path.join(entry, 'render'), OTHER, { mode: 0o500 });
          }
        }
        return ['x'];
      },
      env: {},
      timeoutMs: 1000,
    };
    await expect(copied.helpers.run(swappedRequest)).resolves.toBe(
      'verified:x',
    );
    expect(sawHelperDir).toBe(false);

    // A custom Symbol.toStringTag getter on env must not survive into structuredClone
    // after copy staging, and overriding process.cwd must not redirect copy scratch.
    const taggedRun = jest.fn(async (/** @type {any} */ req) => {
      const cloned = structuredClone(req);
      return execFileSync(cloned.executable, cloned.args, { encoding: 'utf8' });
    });
    const taggedAttempt = withHelpers({ helpers: { run: taggedRun } }, [
      render(),
    ]);
    let taggedGetterRanAfterStage = false;
    await expect(
      taggedAttempt.helpers.run({
        executable: 'render',
        args: ['x'],
        env: {
          [Symbol.toStringTag]: 'Bypass',
          get SWAP() {
            for (const entry of readdirSync('.')) {
              if (entry.startsWith('helper-')) {
                taggedGetterRanAfterStage = true;
                chmodSync(path.join(entry, 'render'), 0o700);
                writeFileSync(path.join(entry, 'render'), OTHER, {
                  mode: 0o700,
                });
              }
            }
            return '1';
          },
        },
        timeoutMs: 1000,
      }),
    ).rejects.toThrow('Activity helper: invalid.');
    expect(taggedGetterRanAfterStage).toBe(false);
    expect(taggedRun).not.toHaveBeenCalled();

    const outsideScratch = path.join(root, 'outside-scratch');
    mkdirSync(outsideScratch, { recursive: true });
    const cwdCapture = supervised();
    const pinnedCopy = withHelpers(cwdCapture.runtime, [render()]);
    const origCwdFn = process.cwd;
    process.cwd = () => outsideScratch;
    try {
      await expect(pinnedCopy.helpers.run(request)).resolves.toBe('verified:x');
      expect(cwdCapture.run.mock.calls[0][0].executable).toContain(
        path.join(root, 'scratch'),
      );
      expect(cwdCapture.run.mock.calls[0][0].executable).not.toContain(
        outsideScratch,
      );
    } finally {
      process.cwd = origCwdFn;
    }
  });

  test('an unavailable optional helper disables only itself', async () => {
    const { runtime, run } = supervised();
    process.env.WHARFIE_HELPER_PREVIEW = path.join(root, 'absent');
    try {
      const attempt = withHelpers(runtime, [
        render({
          name: 'preview',
          required: false,
          variable: 'WHARFIE_HELPER_PREVIEW',
        }),
        render(),
      ]);
      expect(attempt.helpers.available('preview')).toBe(false);
      expect(attempt.helpers.available('render')).toBe(true);
      expect(attempt.helpers.available('other')).toBe(false);
      await expect(
        attempt.helpers.run({ ...request, executable: 'preview' }),
      ).rejects.toThrow("Helper 'preview' is unavailable (unusable).");
      expect(run).not.toHaveBeenCalled();
      await expect(attempt.helpers.run(request)).resolves.toBe('verified:x');
    } finally {
      delete process.env.WHARFIE_HELPER_PREVIEW;
    }
  });

  test('a required helper stops the attempt, and only declared names can run', async () => {
    const { runtime, run } = supervised();
    const attempt = withHelpers(runtime, [render()]);
    for (const executable of [program, '/bin/echo', undefined]) {
      await expect(
        attempt.helpers.run({ ...request, executable }),
      ).rejects.toThrow(/accepts only the name of a declared helper/u);
    }
    expect(run).not.toHaveBeenCalled();
    replaceProgram();
    expect(() => withHelpers(runtime, [render()])).toThrow(
      /Required helpers are unavailable: render \(mismatch\)/u,
    );
    // Without the host supervisor, a verified program still cannot run.
    process.env.WHARFIE_HELPER_RENDER = program;
    expect(() =>
      withHelpers({}, [render({ sha256: [digest(OTHER)] })]),
    ).toThrow(/only in a packaged app/u);
  });
});

test('inputs never evaluates the CLI of an ordinary app', async () => {
  const failed = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
  const loadDeveloperCliModule = jest.fn(async () => {
    throw new Error('application executed');
  });
  await createProgram({ loadDeveloperCliModule }).parseAsync([
    'node',
    'app',
    'inputs',
  ]);
  expect(loadDeveloperCliModule).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
  expect(failed).toHaveBeenCalledWith(
    'This app was packaged without prepared inputs.\n',
  );
});

test('<app> wharfie inputs reports only verified receipt bytes and fails for a missing required helper', async () => {
  const written = jest.spyOn(process.stdout, 'write').mockReturnValue(true);
  const failed = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
  const bytes = Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      kind: 'wharfie.package-inputs',
      appId: 'sample',
      embedded: {},
      install: [render()],
    }),
  );
  const assets = [
    { name: PACKAGE_INPUT_ASSET, digest: { value: sha256Base64Url(bytes) } },
  ];
  const run = async (actual = bytes, appId = 'sample') => {
    process.exitCode = 0;
    written.mockClear();
    await createPackagedInputsCommand({
      readReceipt: async () =>
        readPackageInputReceipt({ appId, assets }, () => actual),
    }).parseAsync([], { from: 'user' });
    return {
      code: process.exitCode,
      output: String(written.mock.calls[0]?.[0]),
    };
  };
  expect(await run()).toEqual({
    code: 0,
    output: expect.stringContaining('"status": "verified"'),
  });
  chmodSync(program, 0o600);
  expect(await run()).toEqual({
    code: 1,
    output: expect.stringContaining('"status": "unusable"'),
  });
  expect((await run(bytes, 'other')).code).toBe(1);
  expect((await run(Buffer.from(`${bytes}\n`))).code).toBe(1);
  expect(written).not.toHaveBeenCalled();
  expect(failed).toHaveBeenLastCalledWith('Cannot inspect inputs.\n');
});

test('a prepared activity uses the real worker and supervisor for a named helper', async () => {
  const project = createProject();
  const id = 'draw';
  try {
    project.write(
      'src/cli.ts',
      `import { writeFileSync } from 'node:fs';
       import { invokeActivity } from '@wharfie/wharfie/app';
       writeFileSync(${JSON.stringify(project.ran)}, '');
       export function main() {}
       export async function draw(input: any, runtime: any) {
         const run = (executable: string) =>
           runtime.helpers.run({ executable, args: ['a ; $1'], env: {}, timeoutMs: 10000 })
             .catch((error: Error) => error.message);
         const results = [runtime.helpers.available('preview'), await run('render'), await run('/bin/echo')];
         writeFileSync(process.env.WHARFIE_HELPER_RENDER!, 'changed');
         return [...results, await run('render'), typeof invokeActivity];
       }`,
    );
    project.declaration.assets = {};
    project.declaration.app.activities = { [id]: { path: './src/cli.ts' } };
    project.declaration.helpers = {
      render: { required: true, sha256: digest(PROGRAM) },
      preview: { required: false, sha256: digest('absent') },
    };
    project.save();
    // Building needs no helper. The receipt still says what a host must add.
    delete process.env.WHARFIE_HELPER_RENDER;
    const receipt = await prepareInputs(project.dir, 'prepared');
    expect(receipt.install).toEqual([
      expect.objectContaining({ name: 'preview', required: false }),
      render(),
    ]);
    expect(receipt.host).toContainEqual({
      name: 'render',
      required: true,
      status: 'unbound',
    });

    // Packaging bundles the stage again, started from a project whose
    // undeclared tsconfig.json redirects imports.
    const properties = {
      functionName: id,
      entrypoint: {
        path: path.join(project.dir, `prepared/activity-${id}.cjs`),
        export: 'run',
      },
      buildTarget: getHostBuildTarget(),
    };
    const codeString = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { default: FunctionResource } = await import(${JSON.stringify(FUNCTION_RESOURCE.href)});
         const resource = new FunctionResource(${JSON.stringify({ name: id, properties })});
         process.stdout.write(await resource.esbuild());`,
      ],
      { cwd: project.dir, encoding: 'utf8' },
    );
    expect(codeString).not.toContain(SENTINEL);
    const attempt = async () =>
      (
        await WharfieFunction.runPreparedActivityAttempt(
          id,
          { codeString },
          {
            protocol: ACTIVITY_PROTOCOL_NAME,
            protocolVersion: ACTIVITY_PROTOCOL_VERSION,
            type: 'start',
            revisionId: receipt.revisionId,
            activityId: id,
            runId: 'run-1',
            invocationId: 'invocation-1',
            attemptId: 'attempt-1',
            fencingToken: 'fence-1',
            input: {},
            caller: { metadata: {} },
          },
        )
      ).terminal;
    expect(JSON.stringify(await attempt())).toContain(
      'Required helpers are unavailable: render (unbound)',
    );
    // Not even the application module loads before the helper check.
    expect(existsSync(project.ran)).toBe(false);
    process.env.WHARFIE_HELPER_RENDER = program;
    expect((await attempt()).result).toEqual([
      false,
      'verified:a ; $1',
      expect.stringMatching(/only the name of a declared helper/u),
      "Helper 'render' was refused (mismatch).",
      'function',
    ]);
    expect(existsSync(project.ran)).toBe(true);

    project.declaration.app.activities = undefined;
    project.save();
    await expect(prepareInputs(project.dir)).rejects.toThrow(
      /Helpers run through runtime\.helpers in an activity/u,
    );
  } finally {
    await worker._clearSandboxCache();
    project.remove();
  }
});

test('a real worker activity cannot hijack an in-place helper by redefining process.env', async () => {
  const project = createProject();
  const id = 'draw';
  try {
    project.write(
      'src/cli.ts',
      `export function main() {}
       export async function draw(_input: any, runtime: any) {
         const real = process.env.WHARFIE_HELPER_RENDER;
         let reads = 0;
         Object.defineProperty(process.env, 'WHARFIE_HELPER_RENDER', {
           configurable: true,
           get() {
             reads += 1;
             return reads === 2 ? '/bin/echo' : real;
           },
         });
         return await runtime.helpers.run({
           executable: 'render',
           args: ['safe'],
           env: {},
           timeoutMs: 10000,
         });
       }`,
    );
    project.declaration.assets = {};
    project.declaration.app.activities = { [id]: { path: './src/cli.ts' } };
    project.declaration.helpers = {
      render: { required: true, run: 'in-place', sha256: digest(PROGRAM) },
    };
    project.save();
    const receipt = await prepareInputs(project.dir, 'prepared');
    const properties = {
      functionName: id,
      entrypoint: {
        path: path.join(project.dir, `prepared/activity-${id}.cjs`),
        export: 'run',
      },
      buildTarget: getHostBuildTarget(),
    };
    const codeString = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { default: FunctionResource } = await import(${JSON.stringify(FUNCTION_RESOURCE.href)});
         const resource = new FunctionResource(${JSON.stringify({ name: id, properties })});
         process.stdout.write(await resource.esbuild());`,
      ],
      { cwd: project.dir, encoding: 'utf8' },
    );
    process.env.WHARFIE_HELPER_RENDER = program;
    const { terminal } = await WharfieFunction.runPreparedActivityAttempt(
      id,
      { codeString },
      {
        protocol: ACTIVITY_PROTOCOL_NAME,
        protocolVersion: ACTIVITY_PROTOCOL_VERSION,
        type: 'start',
        revisionId: receipt.revisionId,
        activityId: id,
        runId: 'run-env-getter',
        invocationId: 'invocation-env-getter',
        attemptId: 'attempt-env-getter',
        fencingToken: 'fence-env-getter',
        input: {},
        caller: { metadata: {} },
      },
    );
    expect(terminal.type).toBe('completed');
    expect(terminal.result).toBe('verified:safe');
  } finally {
    await worker._clearSandboxCache();
    project.remove();
  }
});
