/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { afterEach, expect, it } from '@jest/globals';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  lstatSync,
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
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareMacOSLoginAgent } from '../../scripts/macos-login-agent.js';
import { createSha256Id } from '../../src/core/runtime/content-id.js';

const itOnMac =
  process.platform === 'darwin' && process.geteuid?.() ? it : it.skip;
/** @type {string[]} */
const owned = [];
afterEach(() => {
  for (const root of owned.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const directory = realpathSync(
    mkdtempSync(join(tmpdir(), "agent's $(false) test-")),
  );
  owned.push(directory);
  const home = join(directory, 'home');
  const appRoot = join(directory, 'app-data');
  const dataRoot = join(directory, 'data');
  for (const root of [home, appRoot, dataRoot])
    mkdirSync(root, { mode: 0o700 });
  const artifactIds = [
    createSha256Id({ prefix: 'waf1', payload: readFileSync('/usr/bin/true') }),
  ];
  return {
    directory,
    label: 'io.wharfie.test',
    appId: 'example',
    appRootVariable: 'EXAMPLE_HOME',
    home,
    dataRoot,
    appRoot,
    artifactIds,
  };
}

itOnMac(
  'binds the agent and operator to the same literal paths and refuses a replaced volume or executable',
  () => {
    const options = fixture();
    const { launcher, plist, binary } = prepareMacOSLoginAgent(options);
    expect(binary).toBe(join(options.directory, 'app'));
    const definition = JSON.parse(
      execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist], {
        encoding: 'utf8',
      }),
    );
    expect(definition).toMatchObject({
      ProgramArguments: ['/bin/sh', launcher, 'worker'],
      LimitLoadToSessionType: 'Aqua',
      RunAtLoad: true,
      KeepAlive: false,
      EnvironmentVariables: {
        WHARFIE_DATA_ROOT: options.dataRoot,
        EXAMPLE_HOME: options.appRoot,
        HOME: options.home,
      },
    });
    copyFileSync('/usr/bin/true', binary);
    chmodSync(binary, 0o700);
    const invoke = (
      args = ['ops', 'list'],
      env = definition.EnvironmentVariables,
    ) =>
      spawnSync('/bin/sh', [launcher, ...args], {
        env,
        encoding: 'utf8',
        timeout: 3000,
      }).status;
    expect(invoke()).toBe(0);
    expect(invoke(['worker'])).toBe(0);
    expect(lstatSync(launcher).mode & 0o777).toBe(0o700);
    expect(lstatSync(plist).mode & 0o777).toBe(0o600);
    chmodSync(binary, 0o755);
    expect(invoke()).toBe(78);
    chmodSync(binary, 0o700);
    const scratch = definition.EnvironmentVariables.TMPDIR;
    const replaced = join(options.directory, 'old-scratch');
    renameSync(scratch, replaced);
    mkdirSync(scratch, { mode: 0o700 });
    expect(invoke()).toBe(78);
    rmSync(scratch, { recursive: true });
    renameSync(replaced, scratch);
    expect(invoke(['ops', 'worker'])).toBe(78);
    expect(invoke(['ops', '--', 'worker'])).toBe(78);
    expect(invoke(['ops', 'list'], { EXAMPLE_HOME: options.dataRoot })).toBe(
      78,
    );
    const moved = join(options.directory, 'old');
    renameSync(options.dataRoot, moved);
    expect(invoke()).toBe(78);
    mkdirSync(options.dataRoot, { mode: 0o700 });
    expect(invoke(['worker'])).toBe(78);
    expect(readdirSync(options.dataRoot)).toEqual([]);
    rmSync(options.dataRoot, { recursive: true });
    symlinkSync(moved, options.dataRoot);
    expect(invoke()).toBe(78);
    rmSync(options.dataRoot);
    renameSync(moved, options.dataRoot);
    expect(invoke()).toBe(0);
    copyFileSync('/usr/bin/false', binary);
    chmodSync(binary, 0o700);
    expect(invoke()).toBe(78);
    expect(invoke(['wharfie', 'worker', '--supervised', 'unused'])).toBe(78);
  },
);

itOnMac(
  'observes a stopped worker separately and preserves the last dated report on probe errors',
  () => {
    const options = fixture();
    const app = join(options.directory, 'app');
    const result = join(options.directory, 'result');
    writeFileSync(
      app,
      `#!/bin/sh
[ "$*" = "wharfie doctor --require-supervisor --json" ] || exit 99
read -r code <./result
echo "{\\"observed\\":$code}"
exit "$code"
`,
      { mode: 0o700 },
    );
    execFileSync('/usr/bin/codesign', ['--sign', '-', app]);
    const { monitorPlist, launcher, health } = prepareMacOSLoginAgent({
      ...options,
      artifactIds: [
        createSha256Id({ prefix: 'waf1', payload: readFileSync(app) }),
      ],
    });
    const job = JSON.parse(
      execFileSync(
        '/usr/bin/plutil',
        ['-convert', 'json', '-o', '-', monitorPlist],
        { encoding: 'utf8' },
      ),
    );
    expect(job).toMatchObject({
      Label: `${options.label}.doctor`,
      ProgramArguments: ['/bin/sh', launcher, 'monitor'],
      KeepAlive: false,
      // Loading it at login must not race the worker for the store.
      RunAtLoad: false,
      StartInterval: 300,
    });
    const check = () =>
      spawnSync('/bin/sh', [launcher, 'monitor'], {
        env: job.EnvironmentVariables,
        timeout: 5000,
      }).status;
    for (const code of [0, 2]) {
      writeFileSync(result, `${code}\n`);
      expect(check()).toBe(code);
      expect(JSON.parse(readFileSync(health, 'utf8'))).toEqual({
        observed: code,
      });
      expect(lstatSync(health).mode & 0o777).toBe(0o600);
    }
    const saved = readFileSync(health, 'utf8');
    for (const code of [1, 78]) {
      writeFileSync(result, `${code}\n`);
      expect(check()).toBe(code);
      expect(readFileSync(health, 'utf8')).toBe(saved);
    }
    // The monitor runs the binary itself, so it must keep the launcher's checks.
    writeFileSync(result, '0\n');
    chmodSync(app, 0o755);
    expect(check()).toBe(78);
    expect(readFileSync(health, 'utf8')).toBe(saved);
    expect(readdirSync(job.EnvironmentVariables.TMPDIR)).toEqual([]);
  },
);

itOnMac(
  'runs the named binary for every role with a private, minimal environment',
  () => {
    const options = fixture();
    const executableName = 'Example Worker';
    const app = join(options.directory, executableName);
    writeFileSync(app, '#!/bin/sh\n/usr/bin/env\n', { mode: 0o700 });
    execFileSync('/usr/bin/codesign', ['--sign', '-', app], { timeout: 3000 });
    const helper = join(options.directory, "private 'helper' $(echo nope);x");
    const { launcher, health, binary } = prepareMacOSLoginAgent({
      ...options,
      executableName,
      helpers: { 'draw-pdf': helper },
      artifactIds: [
        createSha256Id({ prefix: 'waf1', payload: readFileSync(app) }),
      ],
    });
    expect(binary).toBe(app);
    for (const args of [['ops', 'list'], ['worker'], ['monitor']]) {
      const stdout = execFileSync('/bin/sh', [launcher, ...args], {
        env: {
          PATH: '/wrong',
          TMPDIR: '/wrong',
          NODE_OPTIONS: 'private-sentinel',
          OTHER: 'private-sentinel',
          // Adding a binding to the job instead of the profile has no effect.
          WHARFIE_HELPER_OTHER: 'private-sentinel',
        },
        encoding: 'utf8',
        timeout: 3000,
      });
      const output =
        args[0] === 'monitor' ? readFileSync(health, 'utf8') : stdout;
      expect(output.trim().split('\n')).toEqual(
        expect.arrayContaining([
          `HOME=${options.home}`,
          `WHARFIE_DATA_ROOT=${options.dataRoot}`,
          `EXAMPLE_HOME=${options.appRoot}`,
          `TMPDIR=${join(options.directory, 'tmp')}`,
          'PATH=/usr/bin:/bin:/usr/sbin:/sbin',
          `WHARFIE_HELPER_DRAW_PDF=${helper}`,
        ]),
      );
      expect(output).not.toMatch(/wrong|private-sentinel/);
    }
    renameSync(binary, join(options.directory, 'app'));
    symlinkSync('app', binary);
    expect(spawnSync(launcher, ['ops', 'list'], { env: {} }).status).toBe(78);
  },
);

itOnMac(
  'rejects the exact allowed bytes when the signing requirement fails',
  () => {
    const { launcher, binary } = prepareMacOSLoginAgent({
      ...fixture(),
      identityHash: 'A'.repeat(40),
    });
    copyFileSync('/usr/bin/true', binary);
    chmodSync(binary, 0o700);
    const result = spawnSync('/bin/sh', [launcher, 'ops', 'list'], {
      env: {},
      encoding: 'utf8',
      timeout: 3000,
    });
    expect(result.status).toBe(78);
    expect(result.stderr).toMatch(/^recovery-required:/);
    expect(result.stderr).not.toContain('A'.repeat(40));
  },
);

itOnMac(
  'rejects private path and artifact policy errors before creating a profile',
  () => {
    const options = fixture();
    for (const invalid of /** @type {Record<string, any>[]} */ ([
      { artifactIds: [] },
      { artifactIds: ['waf1_invalid'] },
      { label: '../escape' },
      { executableName: '../escape' },
      { executableName: 'launch.sh' },
      { executableName: 'TMP' },
      { executableName: 'Example\nWorker' },
      { executableName: 'Example ' },
      { executableName: '' },
      { appRootVariable: 'WHARFIE_CONTROL_ROOT' },
      { appRootVariable: 'X;false_HOME' },
      { appRoot: options.appRoot + '/' },
      { identityHash: '-' },
      { helpers: null },
      { helpers: [] },
      { helpers: ['/bin/sh'] },
      { helpers: { renderer: 123 } },
      { helpers: { renderer: 'relative/renderer' } },
      { helpers: { renderer: '/line\nbreak' } },
      { helpers: { '../escape': '/bin/sh' } },
    ])) {
      expect(() =>
        prepareMacOSLoginAgent({ ...options, ...invalid }),
      ).toThrow();
    }
    chmodSync(options.dataRoot, 0o755);
    expect(() => prepareMacOSLoginAgent(options)).toThrow(/owner-controlled/);
    expect(readdirSync(options.directory).sort()).toEqual([
      'app-data',
      'data',
      'home',
    ]);
  },
);
