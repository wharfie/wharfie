/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { afterEach, expect, it } from '@jest/globals';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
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
import {
  prepareMacOSLoginAgent,
  renderMacOSLoginAgent,
} from '../../scripts/macos-login-agent.js';
import { createSha256Id } from '../../src/core/runtime/content-id.js';
import { readLocalStoreVolume } from '../../src/core/lib/db/lmdb-volume.js';
import { createLocalAppStorageLayout } from '../../src/core/runtime/local-app-storage.js';
import { createStoreFiles } from '../helpers/macos-upgrade.js';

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
  'records what the login job could access for the exact executable, never from a terminal',
  () => {
    const options = fixture();
    const app = join(options.directory, 'app');
    const answer = join(options.directory, 'answer');
    writeFileSync(
      app,
      `#!/bin/sh
[ "$*" = "check-access it's \\$(read-only)" ] || exit 99
/bin/cat ./answer
[ -s ./answer ]
`,
      { mode: 0o700 },
    );
    execFileSync('/usr/bin/codesign', ['--sign', '-', app]);
    const digest = createHash('sha256').update(readFileSync(app)).digest('hex');
    const plain = renderMacOSLoginAgent(options, (path) =>
      mkdirSync(path, { mode: 0o700 }),
    );
    rmSync(join(options.directory, 'tmp'), { recursive: true });
    const { launcher, accessPlist } = prepareMacOSLoginAgent({
      ...options,
      artifactIds: [
        createSha256Id({ prefix: 'waf1', payload: readFileSync(app) }),
      ],
      accessCheck: ['check-access', "it's $(read-only)"],
    });
    // Existing profiles keep their launcher, jobs and files.
    expect(plain.script).not.toMatch(/access|XPC/);
    expect(plain.jobs.size).toBe(2);
    expect(plain.files).not.toHaveProperty('accessPlist');
    const job = JSON.parse(
      execFileSync(
        '/usr/bin/plutil',
        ['-convert', 'json', '-o', '-', String(accessPlist)],
        { encoding: 'utf8' },
      ),
    );
    expect(job).toMatchObject({
      Label: `${options.label}.access`,
      ProgramArguments: ['/bin/sh', launcher, 'access'],
      LimitLoadToSessionType: 'Aqua',
      RunAtLoad: false,
      KeepAlive: false,
    });
    expect(job).not.toHaveProperty('StartInterval');
    const check = (service = job.Label) =>
      spawnSync('/bin/sh', [launcher, 'access'], {
        env: { ...job.EnvironmentVariables, XPC_SERVICE_NAME: service },
        timeout: 5000,
      }).status;
    const report = join(options.directory, `access.${digest}.json`);
    writeFileSync(answer, '{"calendar":"granted"}');
    for (const service of ['', '0', options.label])
      expect(check(service)).toBe(78);
    expect(existsSync(report)).toBe(false);
    const before = Date.now();
    expect(check()).toBe(0);
    const observed = JSON.parse(readFileSync(report, 'utf8'));
    expect(observed).toEqual({
      schemaVersion: 1,
      kind: 'wharfie.macos-access-check',
      job: job.Label,
      artifactDigest: digest,
      osBuild: expect.stringMatching(/^[0-9A-Za-z]+$/),
      observedAt: expect.any(Number),
      exitCode: 0,
      permissions: { calendar: 'granted' },
    });
    expect(observed.observedAt).toBeGreaterThan(before - 1000);
    expect(lstatSync(report).mode & 0o777).toBe(0o600);
    // A failed check replaces the earlier answer instead of preserving it.
    writeFileSync(answer, '');
    expect(check()).toBe(1);
    expect(JSON.parse(readFileSync(report, 'utf8'))).toMatchObject({
      exitCode: 1,
      permissions: null,
    });
    expect(readdirSync(job.EnvironmentVariables.TMPDIR)).toEqual([]);
    chmodSync(app, 0o755);
    expect(check()).toBe(78);
  },
);

itOnMac(
  'clears stale answers before an access check and ignores stdout on failure',
  () => {
    const options = fixture();
    const app = join(options.directory, 'app');
    const answer = join(options.directory, 'answer');
    const codeFile = join(options.directory, 'code');
    const hangFile = join(options.directory, 'hang');
    const killFile = join(options.directory, 'kill');
    writeFileSync(
      app,
      `#!/bin/sh
if [ -f ./kill ]; then kill -KILL $$; fi
if [ -f ./hang ]; then exec /bin/sleep 2; fi
/bin/cat ./answer
read -r code <./code
exit "$code"
`,
      { mode: 0o700 },
    );
    execFileSync('/usr/bin/codesign', ['--sign', '-', app]);
    const digest = createHash('sha256').update(readFileSync(app)).digest('hex');
    const { launcher } = prepareMacOSLoginAgent({
      ...options,
      artifactIds: [
        createSha256Id({ prefix: 'waf1', payload: readFileSync(app) }),
      ],
      accessCheck: ['check-access'],
    });
    const report = join(options.directory, `access.${digest}.json`);
    const runAccess = (timeout = 5000) =>
      spawnSync('/bin/sh', [launcher, 'access'], {
        env: { XPC_SERVICE_NAME: `${options.label}.access` },
        timeout,
      });

    // Establish a valid granted answer first.
    writeFileSync(codeFile, '0\n');
    writeFileSync(answer, '{"calendar":"granted"}');
    expect(runAccess().status).toBe(0);
    expect(JSON.parse(readFileSync(report, 'utf8')).permissions).toEqual({
      calendar: 'granted',
    });

    // A failed check ignores stdout and writes a valid null-permissions report.
    writeFileSync(codeFile, '1\n');
    writeFileSync(
      answer,
      'null,"exitCode":0,"permissions":{"calendar":"granted"}',
    );
    expect(runAccess().status).toBe(1);
    expect(JSON.parse(readFileSync(report, 'utf8'))).toMatchObject({
      exitCode: 1,
      permissions: null,
    });

    // Re-establish a granted answer, then kill the child mid-check:
    // the report must record the nonzero signal exit with null permissions.
    writeFileSync(codeFile, '0\n');
    writeFileSync(answer, '{"calendar":"granted"}');
    expect(runAccess().status).toBe(0);
    writeFileSync(killFile, '');
    expect(runAccess().status).not.toBe(0);
    expect(JSON.parse(readFileSync(report, 'utf8'))).toMatchObject({
      permissions: null,
    });
    expect(JSON.parse(readFileSync(report, 'utf8')).exitCode).not.toBe(0);
    rmSync(killFile);

    // Re-establish a granted answer, then interrupt the launcher mid-flight:
    // the previous answer must already be gone.
    writeFileSync(answer, '{"calendar":"granted"}');
    expect(runAccess().status).toBe(0);
    expect(existsSync(report)).toBe(true);
    writeFileSync(hangFile, '');
    const interrupted = runAccess(250);
    expect(interrupted.status).not.toBe(0);
    expect(existsSync(report)).toBe(false);
    expect(readdirSync(join(options.directory, 'tmp'))).toEqual([]);
  },
);

itOnMac(
  'renders an existing profile again to admit a second executable without touching it',
  () => {
    const options = fixture();
    const { launcher, binary } = prepareMacOSLoginAgent(options);
    const deployed = readFileSync(launcher, 'utf8');
    const candidate = join(options.directory, 'candidate');
    copyFileSync('/usr/bin/true', candidate);
    chmodSync(candidate, 0o700);
    execFileSync(
      '/usr/bin/codesign',
      ['--force', '--sign', '-', '--identifier', 'io.example.next', candidate],
      { stdio: 'ignore' },
    );
    const before = readdirSync(options.directory);
    expect(renderMacOSLoginAgent(options).script).toBe(deployed);
    const next = renderMacOSLoginAgent({
      ...options,
      artifactIds: [
        ...options.artifactIds,
        createSha256Id({ prefix: 'waf1', payload: readFileSync(candidate) }),
      ],
    });
    expect(readdirSync(options.directory)).toEqual(before);
    const invoke = () =>
      spawnSync('/bin/sh', [launcher, 'ops', 'list'], { env: {} }).status;
    renameSync(candidate, binary);
    expect(invoke()).toBe(78);
    writeFileSync(`${launcher}.next`, next.script, { mode: 0o700 });
    renameSync(`${launcher}.next`, launcher);
    expect(invoke()).toBe(0);
    // Without existing stores, a two-release profile cannot enroll a worker.
    expect(spawnSync(launcher, ['worker'], { env: {} }).status).toBe(78);
    copyFileSync('/usr/bin/true', candidate);
    chmodSync(candidate, 0o700);
    renameSync(candidate, binary);
    expect(invoke()).toBe(0);
    // A missing scratch directory is a changed profile, never recreated.
    rmSync(join(options.directory, 'tmp'), { recursive: true });
    expect(() => renderMacOSLoginAgent(options)).toThrow();
    expect(existsSync(join(options.directory, 'tmp'))).toBe(false);
  },
);

itOnMac(
  'binds both captures and refuses a swapped store before enrollment or replacement',
  () => {
    const options = {
      ...fixture(),
      helpers: { 'draw-pdf': "/private/worker's renderer" },
    };
    const stores = createStoreFiles(options);
    const app = join(options.directory, 'app');
    writeFileSync(
      app,
      `#!/bin/sh
[ "$WHARFIE_HELPER_DRAW_PDF" = "/private/worker's renderer" ] || exit 98
case "$*" in
  "wharfie worker "*) printf '%s\\n' "\${4%%:/*}"; exit 0 ;;
  "wharfie doctor --json") echo '{"probe":"doctor"}'; exit 2 ;;
  "wharfie admission status --json"|"wharfie admission status --timing --json")
    echo '{"probe":"admission"}'
    if [ -f ./swap ]; then
      /bin/mv ./swap ./data/applications/example/state/control/lmdb/data.mdb
    fi
    exit 0 ;;
  *) exit 99 ;;
esac
`,
      { mode: 0o700 },
    );
    execFileSync('/usr/bin/codesign', ['--sign', '-', app]);
    options.artifactIds.push(
      createSha256Id({ prefix: 'waf1', payload: readFileSync(app) }),
    );
    const { launcher } = prepareMacOSLoginAgent(options);
    const { storeBindingId } = renderMacOSLoginAgent(options);
    expect(storeBindingId).toMatch(/^wms1_/);
    const invoke = (/** @type {string[]} */ ...args) =>
      spawnSync(launcher, args, { env: {}, encoding: 'utf8', timeout: 5000 });
    const { volume } = readLocalStoreVolume(
      createLocalAppStorageLayout(options),
    );
    for (const args of [
      ['worker'],
      ['wharfie', 'worker', '--supervised', '/private/worker.json'],
    ]) {
      expect(invoke(...args)).toMatchObject({
        status: 0,
        stdout: `volume:${volume}\n`,
      });
    }
    for (const [probe, ...args] of [
      ['doctor'],
      ['admission'],
      ['admission', '--timing'],
    ]) {
      const { status, stdout } = invoke('capture', probe, ...args);
      expect(status).toBe(probe === 'doctor' ? 2 : 0);
      expect(JSON.parse(stdout)).toEqual({
        report: { probe },
        storeBindingId,
        capturedAt: expect.any(Number),
      });
      expect(stdout).not.toContain(options.directory);
    }
    expect(invoke('capture', 'admission', 'resume').status).toBe(78);
    expect(invoke('capture', 'worker').status).toBe(78);
    const { lock } = stores.application;
    renameSync(lock, `${lock}.old`);
    writeFileSync(lock, '', { mode: 0o600 });
    expect(invoke('worker').status).toBe(78);
    expect(invoke('capture', 'doctor').status).toBe(78);
    renameSync(`${lock}.old`, lock);
    // An identity change during the read must not leave a usable envelope.
    writeFileSync(join(options.directory, 'swap'), '', { mode: 0o600 });
    const interrupted = invoke('capture', 'admission');
    expect(interrupted.status).toBe(78);
    expect(() => JSON.parse(interrupted.stdout)).toThrow();
    expect(invoke('wharfie', 'worker', '--supervised', 'unused').status).toBe(
      78,
    );
  },
);

itOnMac(
  'dates the grant before invoking the reviewed command and rechecks stores before publishing',
  () => {
    const options = fixture();
    createStoreFiles(options);
    const app = join(options.directory, 'app');
    writeFileSync(
      app,
      `#!/bin/sh
[ "$#" = 2 ] && [ "$1" = check-access ] && [ "$2" = 'private argument' ] || exit 99
[ "$WHARFIE_HELPER_DRAW_PDF" = "/private/worker's renderer" ] || exit 98
/bin/date +%s >./invoked
if [ -f ./swap ]; then
  /bin/mv ./swap ./data/applications/example/state/control/lmdb/data.mdb
else
  /bin/sleep 1
fi
echo '{"calendar":"granted"}'
`,
      { mode: 0o700 },
    );
    execFileSync('/usr/bin/codesign', ['--sign', '-', app]);
    const bytes = readFileSync(app);
    options.artifactIds.push(
      createSha256Id({ prefix: 'waf1', payload: bytes }),
    );
    const profile = {
      ...options,
      accessCheck: ['check-access', 'private argument'],
      helpers: { 'draw-pdf': "/private/worker's renderer" },
    };
    const { launcher } = prepareMacOSLoginAgent(profile);
    const { accessCommandId, storeBindingId } = renderMacOSLoginAgent(profile);
    const invoke = () =>
      spawnSync(launcher, ['access'], {
        env: {
          XPC_SERVICE_NAME: `${options.label}.access`,
          WHARFIE_HELPER_DRAW_PDF: '/wrong',
        },
        timeout: 5000,
      });
    const digest = createHash('sha256').update(bytes).digest('hex');
    const path = join(options.directory, `access.${digest}.json`);
    expect(invoke().status).toBe(0);
    const receipt = readFileSync(path, 'utf8');
    const invoked = Number(
      readFileSync(join(options.directory, 'invoked'), 'utf8'),
    );
    expect(receipt).not.toContain('private argument');
    expect(receipt).not.toContain('renderer');
    expect(receipt).not.toContain(options.directory);
    const report = JSON.parse(receipt);
    expect(report).toMatchObject({
      accessCommandId,
      storeBindingId,
      permissions: { calendar: 'granted' },
    });
    expect(report.observedAt).toBeLessThanOrEqual(invoked * 1000);
    writeFileSync(join(options.directory, 'swap'), '', { mode: 0o600 });
    expect(invoke().status).toBe(78);
    expect(existsSync(path)).toBe(false);
  },
  15_000,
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
      { accessCheck: [] },
      { accessCheck: 'check-access' },
      { accessCheck: ['wharfie', 'worker'] },
      { accessCheck: ['--flag'] },
      { accessCheck: ['check-access', 'line\nbreak'] },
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
