/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  copyFileSync,
  cpSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCommand } from '../../scripts/package-verification.js';
import {
  getCommandFailure,
  recordCommandFailure,
  retainFailureDiagnostic,
} from '../../scripts/validation-failure.js';

/** @type {string[]} */
const roots = [];
function fixture() {
  const root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), 'wharfie-validation-report-test-')),
  );
  roots.push(root);
  return { root, directory: path.join(root, 'reports'), log: jest.fn() };
}

/** @param {string} root @param {boolean} [wrongNode] */
function stageSeaVerifier(root, wrongNode = false) {
  const scripts = path.join(root, 'scripts');
  const temporary = path.join(root, 'temp');
  mkdirSync(scripts);
  mkdirSync(temporary);
  symlinkSync(
    fileURLToPath(new URL('../../src/', import.meta.url)),
    path.join(root, 'src'),
  );
  const source = fileURLToPath(new URL('../../scripts/', import.meta.url));
  // Copy the complete nested graph and its top-level imports. A symlink back
  // into scripts/ could resolve missing helpers or retain reports in the repo.
  cpSync(path.join(source, 'packaging'), path.join(scripts, 'packaging'), {
    recursive: true,
  });
  for (const file of readdirSync(source)) {
    if (file.endsWith('.js'))
      copyFileSync(path.join(source, file), path.join(scripts, file));
  }
  const metadata = JSON.parse(
    readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
  );
  if (wrongNode) metadata.devEngines.runtime.version = '0.0.0';
  writeFileSync(path.join(root, 'package.json'), JSON.stringify(metadata));
  return { scripts, temporary };
}

// Drive the entry past installation without spawning npm or building a SEA.
// Only these additional cases replace the costly stages in the private copy.
/** @param {string} scripts */
function stageSeaScenarios(scripts) {
  const sea = path.join(scripts, 'packaging', 'sea');
  for (const name of ['package-verification', 'package-sea-verification']) {
    copyFileSync(
      path.join(scripts, `${name}.js`),
      path.join(scripts, `real-${name}.js`),
    );
  }
  writeFileSync(
    path.join(scripts, 'package-verification.js'),
    `
    export * from './real-package-verification.js';
    import { readJson } from './real-package-verification.js';
    import { createHash } from 'node:crypto';
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { dirname, join } from 'node:path';
    const {version} = readJson('package.json');
    export function createPackageTarball() {
      return { directory: join(process.env.TMPDIR, 'pack'), tarballPath: 'fixture.tgz',
        cleanup() { throw new Error('tarball cleanup'); } };
    }
    export function runCommand(command, args, { cwd }) {
      if (args.includes('fixture.tgz')) {
        for (const name of ['@wharfie/wharfie/package.json', 'lmdb/package.json', '.bin/wharfie']) {
          const file = join(cwd, 'node_modules', name);
          mkdirSync(dirname(file), {recursive: true});
          writeFileSync(file, JSON.stringify({version}));
        }
      }
      if (args[1] === 'package') {
        const output = args[args.indexOf('--output-dir') + 1];
        mkdirSync(output);
        const path = join(output, 'app');
        writeFileSync(path, '{}');
        return {stdout: JSON.stringify({
          revisionId: 'wrv1_' + Buffer.alloc(32, 1).toString('base64url'),
          artifacts: [{path, fileName: 'app', recordPath: path,
            byteDigest: { value: createHash('sha256').update('{}').digest('base64url') }}]
        })};
      }
      return {stdout: version};
    }`,
  );
  writeFileSync(
    path.join(scripts, 'package-sea-verification.js'),
    `
    export {verifierChildStatuses} from './real-package-sea-verification.js';
    export const parsePackageSeaReceipt = JSON.parse;
    export const verifyPackageSeaArtifactHandoff = ({ receipt }) => ({
      revision: {revisionId: receipt.revisionId, contract: {schedules: {}}}
    });`,
  );
  writeFileSync(
    path.join(sea, 'cli.js'),
    `export function verifySourceCli() {}
     export const verifyRelocatedCli = () => ({
       embeddedManifest: {app: {id: 'fixture'}, schedules: {}}
     });`,
  );
  writeFileSync(
    path.join(sea, 'resident.js'),
    `export const createResidentFixture = async () => ({});
     export function verifyResidentRecovery() {
       if (process.env.SEA_FAILURE === 'combined cleanup') throw new Error('resident failure');
       console.log('resident');
     }`,
  );
  writeFileSync(
    path.join(sea, 'schedule.js'),
    `export async function packageAndVerifyRelocatedSeaScheduleRestart() {
       console.log('schedule');
       return {expected: {occurrenceId: 'fixture-occurrence'}};
     }`,
  );
  for (const [file, name] of [
    ['durable', 'verifyDurableExecution'],
    ['effects', 'verifyRelocatedSeaCrashMatrix'],
    ['settlement', 'verifyRelocatedSeaMixedSettlementCrashMatrix'],
    ['reconciliation', 'verifyRelocatedSeaEffectReconciliationCrashMatrix'],
    ['successors', 'verifyRelocatedSeaManagedEffectSuccessorCrashMatrix'],
    ['workflow', 'verifyRelocatedSeaWorkflowCrashMatrix'],
    ['timer-signal', 'verifyRelocatedSeaTimerSignalWorkflow'],
  ]) {
    writeFileSync(
      path.join(sea, `${file}.js`),
      `export async function ${name}() {
        if (process.env.SEA_FAILURE === 'watchdog' && '${file}' === 'workflow') {
          await new Promise(() => setInterval(() => {}, 1000));
        }
        console.log('${file}');
      }`,
    );
  }
}

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

/** @type {import('../../scripts/validation-failure.js').FailureDiagnostic} */
const failure = {
  runner: 'jest',
  phase: 'jest',
  command: 'jest',
  durationMs: 42,
  status: 23,
  signal: null,
};

describe('retained validation failure reports', () => {
  it('uses the nearest recorded cause and ignores cycles and getters', () => {
    const inner = recordCommandFailure(new Error(), 'node', { status: 1 });
    const outer = recordCommandFailure(
      new Error('outer', { cause: inner }),
      'npm',
      { status: 23 },
    );
    expect(getCommandFailure(new Error('wrapper', { cause: outer }))).toEqual({
      command: 'npm',
      status: 23,
      signal: null,
    });
    const cycle = new Error();
    cycle.cause = cycle;
    expect(getCommandFailure(cycle)).toBeUndefined();
    const get = jest.fn(() => inner);
    expect(
      getCommandFailure(Object.defineProperty({}, 'cause', { get })),
    ).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
  });

  it('bounds history and bytes while leaving caller files, links and directories alone', () => {
    const options = fixture();
    mkdirSync(options.directory);
    const callerFile = path.join(options.directory, 'notes.txt');
    writeFileSync(callerFile, 'caller-owned');
    const foreignReport = path.join(
      options.directory,
      'jest-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.json',
    );
    writeFileSync(foreignReport, JSON.stringify({ format: 'caller-data' }));
    const foreignDirectory = path.join(
      options.directory,
      'jest-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.json',
    );
    mkdirSync(foreignDirectory);

    for (let index = 0; index < 30; index += 1)
      retainFailureDiagnostic({ ...failure, status: index }, options);
    const reports = readdirSync(options.directory).filter(
      (file) =>
        file !== path.basename(foreignReport) &&
        file !== path.basename(foreignDirectory) &&
        file !== 'notes.txt',
    );
    expect(reports).toHaveLength(10);
    expect(
      reports
        .map(
          (file) =>
            JSON.parse(readFileSync(path.join(options.directory, file), 'utf8'))
              .status,
        )
        .sort((a, b) => a - b),
    ).toEqual([20, 21, 22, 23, 24, 25, 26, 27, 28, 29]);
    for (const file of reports)
      expect(
        statSync(path.join(options.directory, file)).size,
      ).toBeLessThanOrEqual(2048);
    expect(readFileSync(callerFile, 'utf8')).toBe('caller-owned');
    expect(JSON.parse(readFileSync(foreignReport, 'utf8'))).toEqual({
      format: 'caller-data',
    });
    expect(statSync(foreignDirectory).isDirectory()).toBe(true);
    expect(options.log).toHaveBeenCalledTimes(30);
  });

  it('retains separate histories for Jest and SEA and reports the actual path', () => {
    const options = fixture();
    const jestPath = retainFailureDiagnostic(failure, options);
    for (let index = 0; index < 12; index += 1)
      retainFailureDiagnostic(
        {
          ...failure,
          runner: 'package-sea',
          phase: 'install-package',
          command: 'npm',
        },
        options,
      );
    expect(existsSync(String(jestPath))).toBe(true);
    expect(readdirSync(options.directory)).toHaveLength(11);
    expect(options.log).toHaveBeenCalledWith(
      `Validation failure report: ${jestPath}\n`,
    );
    expect(JSON.parse(readFileSync(String(jestPath), 'utf8'))).toMatchObject(
      failure,
    );
  });

  it('names a timeout sample only when it is a sample file name', () => {
    const options = fixture();
    const sample = 'command-sample-00000000-0000-4000-8000-000000000000.txt';
    const kept = retainFailureDiagnostic(
      { ...failure, runner: 'package-sea', command: 'package-sea', sample },
      options,
    );
    expect(JSON.parse(readFileSync(String(kept), 'utf8')).sample).toBe(
      `samples/${sample}`,
    );
    for (const bad of ['../../etc/passwd', 'command-sample-x.txt', 'a b']) {
      const dropped = retainFailureDiagnostic(
        {
          ...failure,
          runner: 'package-sea',
          command: 'package-sea',
          sample: bad,
        },
        options,
      );
      expect(
        Object.hasOwn(
          JSON.parse(readFileSync(String(dropped), 'utf8')),
          'sample',
        ),
      ).toBe(false);
    }
  });

  it('omits raw arguments, environment, output, error messages and invalid scalar values', () => {
    const options = fixture();
    const error = recordCommandFailure(
      new Error('secret-error'),
      '/private/secret-executable',
      { status: 7, signal: null },
    );
    const input = {
      ...failure,
      ...getCommandFailure(error),
      phase: 'secret phase\n' + 'x'.repeat(10000),
      durationMs: Infinity,
      status: Infinity,
      signal: 'SECRET'.repeat(10000),
      args: ['--token=secret-argument'],
      env: { TOKEN: 'secret-environment' },
      output: 'secret-output',
      error,
    };
    const reportPath = retainFailureDiagnostic(input, options);
    const text = readFileSync(String(reportPath), 'utf8');
    expect(text).not.toMatch(/secret|SECRET|TOKEN|token/);
    expect(JSON.parse(text)).toMatchObject({
      phase: 'unknown',
      command: 'packaged-app',
      durationMs: null,
      status: null,
      signal: null,
    });
    expect(Buffer.byteLength(text)).toBeLessThan(2048);
  });

  it('keeps diagnostic I/O failures and broken stderr from replacing validation failures', () => {
    const options = fixture();
    writeFileSync(options.directory, 'caller-file');
    expect(retainFailureDiagnostic(failure, options)).toBeUndefined();
    expect(readFileSync(options.directory, 'utf8')).toBe('caller-file');
    const writable = fixture();
    const reportPath = retainFailureDiagnostic(failure, {
      ...writable,
      log: () => {
        throw new Error('closed stderr');
      },
    });
    expect(existsSync(String(reportPath))).toBe(true);
    expect(() =>
      retainFailureDiagnostic(failure, {
        ...options,
        log: () => {
          throw new Error('closed stderr');
        },
      }),
    ).not.toThrow();
  });

  it('leaves an occupied publication guard untouched and skips that report', () => {
    const options = fixture();
    mkdirSync(options.directory);
    const guard = path.join(options.directory, '.jest-report.lock');
    mkdirSync(guard);
    writeFileSync(path.join(guard, 'caller-owned'), 'keep');
    expect(retainFailureDiagnostic(failure, options)).toBeUndefined();
    expect(readdirSync(options.directory)).toEqual(['.jest-report.lock']);
    expect(readFileSync(path.join(guard, 'caller-owned'), 'utf8')).toBe('keep');
  });

  it('keeps at most ten reports when independent processes fail concurrently', async () => {
    const options = fixture();
    // A contending writer skips its report. Start at capacity so even one
    // successful child publication has to prune, regardless of scheduling.
    for (let index = 0; index < 10; index += 1) {
      expect(retainFailureDiagnostic(failure, options)).toBeDefined();
    }
    const initial = new Set(readdirSync(options.directory));
    expect(initial.size).toBe(10);
    const helperUrl = new URL(
      '../../scripts/validation-failure.js',
      import.meta.url,
    ).href;
    const script = `
      const { retainFailureDiagnostic } = await import(process.argv[1]);
      for (let index = 0; index < 40; index += 1) {
        retainFailureDiagnostic({ runner: 'jest', phase: 'jest', command: 'jest', durationMs: index, status: 23 }, { directory: process.argv[2], log() {} });
      }
    `;
    const exits = await Promise.all(
      Array.from(
        { length: 4 },
        () =>
          new Promise((resolve, reject) => {
            const child = spawn(
              process.execPath,
              [
                '--input-type=module',
                '--eval',
                script,
                helperUrl,
                options.directory,
              ],
              { stdio: 'ignore' },
            );
            child.once('error', reject);
            child.once('exit', (code) => resolve(code));
          }),
      ),
    );
    expect(exits).toEqual([0, 0, 0, 0]);
    const retained = readdirSync(options.directory);
    expect(retained).toHaveLength(10);
    expect(existsSync(path.join(options.directory, '.jest-report.lock'))).toBe(
      false,
    );
    const published = retained.filter((name) => !initial.has(name));
    expect(published.length).toBeGreaterThan(0);
    for (const name of published) {
      const text = readFileSync(path.join(options.directory, name), 'utf8');
      expect(JSON.parse(text)).toMatchObject({ runner: 'jest', status: 23 });
    }
  });

  const itOnUnix = process.platform === 'win32' ? it.skip : it;
  itOnUnix(
    'never prunes symlinks or hard links and refuses a symlink report directory',
    () => {
      const options = fixture();
      mkdirSync(options.directory);
      const outside = path.join(options.root, 'outside.json');
      writeFileSync(
        outside,
        JSON.stringify({
          format: 'wharfie-validation-failure-v1',
          runner: 'jest',
        }),
      );
      const symbolic = path.join(
        options.directory,
        'jest-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.json',
      );
      const hard = path.join(
        options.directory,
        'jest-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.json',
      );
      symlinkSync(outside, symbolic);
      linkSync(outside, hard);
      for (let index = 0; index < 12; index += 1)
        retainFailureDiagnostic(failure, options);
      expect(existsSync(symbolic)).toBe(true);
      expect(existsSync(hard)).toBe(true);
      expect(readFileSync(outside, 'utf8')).toBe(
        JSON.stringify({
          format: 'wharfie-validation-failure-v1',
          runner: 'jest',
        }),
      );
      const linkedDirectory = path.join(options.root, 'linked-reports');
      symlinkSync(options.directory, linkedDirectory);
      expect(
        retainFailureDiagnostic(failure, {
          ...options,
          directory: linkedDirectory,
        }),
      ).toBeUndefined();
      const parentLink = path.join(options.root, 'linked-parent');
      symlinkSync(options.directory, parentLink);
      expect(
        retainFailureDiagnostic(failure, {
          ...options,
          directory: path.join(parentLink, 'new-reports'),
        }),
      ).toBeUndefined();
      expect(existsSync(path.join(options.directory, 'new-reports'))).toBe(
        false,
      );
    },
  );

  itOnUnix.each([
    { mode: 'preflight', phase: 'preflight', status: null, signal: null },
    {
      mode: 'allocation',
      phase: 'workspace-create',
      status: null,
      signal: null,
    },
    {
      mode: 'command-exit',
      phase: 'package-tarball',
      status: 23,
      signal: null,
    },
    {
      mode: 'command-signal',
      phase: 'package-tarball',
      status: null,
      signal: 'SIGABRT',
    },
    {
      mode: 'report-unavailable',
      phase: 'package-tarball',
      status: 23,
      signal: null,
    },
  ])(
    'reports actual SEA verifier $mode failures and cleans its allocated workspaces',
    ({ mode, phase, status, signal }) => {
      const options = fixture();
      const { scripts, temporary } = stageSeaVerifier(
        options.root,
        mode === 'preflight',
      );
      if (mode === 'report-unavailable')
        writeFileSync(path.join(options.root, '.wharfie'), 'caller-owned');
      const preload = path.join(options.root, 'preload.js');
      writeFileSync(
        preload,
        `
      import childProcess from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      childProcess.spawnSync = () => ({ status: ${status}, signal: ${JSON.stringify(signal)}, stdout: '', stderr: '' });
      syncBuiltinESMExports();
    `,
      );
      const result = spawnSync(
        process.execPath,
        ['--import', preload, path.join(scripts, 'verify-package-sea.js')],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            TMPDIR:
              mode === 'allocation'
                ? path.join(temporary, 'missing')
                : temporary,
          },
          timeout: 10000,
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(readdirSync(temporary)).toEqual([]);
      if (mode === 'report-unavailable') {
        expect(result.stderr).toContain(
          'Could not retain validation failure report',
        );
        expect(result.stderr).toContain('exited with status 23');
        expect(readFileSync(path.join(options.root, '.wharfie'), 'utf8')).toBe(
          'caller-owned',
        );
      } else {
        const directory = path.join(
          options.root,
          '.wharfie',
          'validation-failures',
        );
        const reports = readdirSync(directory);
        expect(reports).toHaveLength(1);
        const reportPath = path.join(directory, String(reports[0]));
        expect(result.stderr).toContain(
          `Validation failure report: ${reportPath}`,
        );
        expect(JSON.parse(readFileSync(reportPath, 'utf8'))).toMatchObject({
          runner: 'package-sea',
          phase,
          status,
          signal,
          command: phase === 'package-tarball' ? 'npm' : 'package-sea',
          durationMs: expect.any(Number),
        });
      }
    },
  );

  itOnUnix.each(['watchdog', 'combined cleanup', 'cleanup'])(
    'retains the actual SEA phase on %s failure',
    (mode) => {
      const { root } = fixture();
      const { scripts, temporary } = stageSeaVerifier(root);
      stageSeaScenarios(scripts);
      const timeout = mode === 'watchdog';
      const result = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          `
          import childProcess from 'node:child_process';
          import fs from 'node:fs';
          import { syncBuiltinESMExports } from 'node:module';
          childProcess.spawnSync = (command, args) => {
            if (command === 'ps') return {stdout:
              (process.pid + 1) + ' ' + process.pid + ' 00:02 S\\n456 ' + process.pid + ' 00:03 S private-args\\n'};
            if (command !== 'pkill') throw new Error('Unexpected launch: ' + command);
            console.log(args.join(' '));
          };
          const remove = fs.rmSync;
          fs.rmSync = (target, options) => {
            if (process.env.SEA_FAILURE === 'combined cleanup' &&
                target.startsWith(process.cwd() + '/temp/wharfie-package-sea-'))
              throw new Error('workspace cleanup');
            remove(target, options);
          };
          syncBuiltinESMExports();
          try { await import('./scripts/verify-package-sea.js'); }
          catch (error) {
            if (!(error instanceof AggregateError)) throw error;
            console.log(JSON.stringify(error.errors.map(e => e.message)));
            process.exitCode = 1;
          }`,
        ],
        {
          cwd: root,
          encoding: 'utf8',
          env: {
            ...process.env,
            TMPDIR: temporary,
            SEA_FAILURE: mode,
            WHARFIE_VERIFY_PACKAGE_SEA_TIMEOUT_MS: timeout ? '100' : '30000',
          },
          timeout: 10000,
        },
      );
      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({
        status: timeout ? 124 : 1,
        stdout: expect.stringMatching(/^durable\n/),
      });
      const lines = result.stdout.trim().split('\n');
      const last = lines.pop();
      if (mode === 'cleanup') {
        expect(lines.pop()).toMatch(/^Verified installed Wharfie /);
        expect(lines.pop()).toMatch(/^Observer control-store reads: /);
      }
      expect(lines).toEqual([
        'durable',
        'effects',
        'settlement',
        'reconciliation',
        'successors',
        ...(timeout ? [] : ['workflow', 'timer-signal']),
        ...(mode === 'cleanup' ? ['resident'] : []),
        ...(mode === 'cleanup' && process.platform === 'linux'
          ? ['schedule']
          : []),
      ]);
      const directory = path.join(root, '.wharfie', 'validation-failures');
      const reports = readdirSync(directory);
      expect(reports).toHaveLength(1);
      const report = readFileSync(path.join(directory, reports[0]), 'utf8');
      expect(JSON.parse(report)).toMatchObject({
        runner: 'package-sea',
        phase:
          mode === 'combined cleanup'
            ? 'resident-recovery'
            : timeout
              ? 'workflow-crash'
              : 'cleanup',
      });
      if (timeout) {
        expect(last).toBe(`-KILL -P ${result.pid}`);
        expect(result.stderr).toContain(
          "exceeded 100ms in phase 'workflow-crash'",
        );
        expect(result.stderr).toContain(
          `${result.pid + 1} ${result.pid} 00:02 S`,
        );
        expect(result.stderr + report).not.toContain('private-args');
      } else if (mode === 'cleanup') {
        expect(JSON.parse(String(last))).toEqual(['tarball cleanup']);
        expect(readdirSync(temporary)).toEqual([]);
      } else {
        expect(JSON.parse(String(last))).toEqual([
          'resident failure',
          'tarball cleanup',
          'workspace cleanup',
          `SEA verifier work remains after cleanup: ${path.join(temporary, readdirSync(temporary)[0])}`,
        ]);
      }
    },
  );

  it.each([
    ['process.exit(23)', 23, null],
    ['process.kill(process.pid, "SIGTERM")', null, 'SIGTERM'],
  ])(
    'preserves real child status or signal from package verification: %s',
    (script, status, signal) => {
      let failure;
      try {
        runCommand(process.execPath, ['--eval', String(script)], {
          capture: true,
        });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(Error);
      expect(getCommandFailure(failure)).toEqual({
        command: 'node',
        status,
        signal,
      });
    },
  );
});
