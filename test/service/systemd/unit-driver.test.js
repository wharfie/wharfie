import { describe, expect, it, jest } from '@jest/globals';
import { promises as fsp } from 'node:fs';
import path from 'node:path';

import { parseSystemdUserManagerUnitPath } from '../../../src/service/systemd/systemd-user-service-manager.js';
import { TARGET, createHarness } from './manager-fixture.js';

describe('systemd user service manager', () => {
  it('parses the live manager UnitPath without confusing escaped paths', () => {
    expect(
      parseSystemdUserManagerUnitPath(
        String.raw`"/home/example user/.config/systemd/user" "/run/\$cash/systemd/user" /run/systemd/user`,
      ),
    ).toEqual([
      '/home/example user/.config/systemd/user',
      '/run/$cash/systemd/user',
      '/run/systemd/user',
    ]);
    expect(
      parseSystemdUserManagerUnitPath(
        String.raw`"/home/example\\user/systemd/user" "/run/example\"user/systemd/user"`,
      ),
    ).toEqual([
      String.raw`/home/example\user/systemd/user`,
      '/run/example"user/systemd/user',
    ]);
    const nonBreakingSpacePath = '/home/example\u00a0user/.config/systemd/user';
    expect(
      parseSystemdUserManagerUnitPath(
        `${nonBreakingSpacePath} /run/systemd/user`,
      ),
    ).toEqual([nonBreakingSpacePath, '/run/systemd/user']);
    expect(() => parseSystemdUserManagerUnitPath('relative/path')).toThrow(
      /invalid UnitPath/,
    );
    expect(() =>
      parseSystemdUserManagerUnitPath(String.raw`/home/example\q/user`),
    ).toThrow(/invalid UnitPath/);
    expect(() =>
      parseSystemdUserManagerUnitPath('"/home/example user'),
    ).toThrow(/invalid UnitPath/);
  });

  it('refuses install without lingering before materializing service state', async () => {
    const harness = await createHarness({ linger: false });

    await expect(harness.operator.install()).rejects.toThrow(
      /lingering is required/,
    );
    await expect(fsp.stat(harness.layout.serviceRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('proves the user manager is reachable before materializing service state', async () => {
    const harness = await createHarness();
    harness.state.failUnitPath = true;

    await expect(harness.operator.install()).rejects.toThrow(
      /user manager unavailable/,
    );
    await expect(fsp.stat(harness.layout.serviceRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('preserves permissions on existing shared XDG and systemd directories', async () => {
    const harness = await createHarness();
    const systemdRoot = path.join(harness.layout.configRoot, 'systemd');
    const unitRoot = path.dirname(harness.layout.unitPath);
    await fsp.mkdir(unitRoot, { recursive: true });
    for (const directory of [
      harness.layout.configRoot,
      systemdRoot,
      unitRoot,
    ]) {
      await fsp.chmod(directory, 0o755);
    }

    await expect(harness.operator.install()).resolves.toMatchObject({
      outcome: 'target-active',
    });
    for (const directory of [
      harness.layout.configRoot,
      systemdRoot,
      unitRoot,
    ]) {
      const stats = await fsp.stat(directory);
      expect(stats.mode & 0o777).toBe(0o755);
    }
  });

  it('refuses a group-writable shared config root without changing it', async () => {
    const harness = await createHarness();
    await fsp.mkdir(harness.layout.configRoot, { recursive: true });
    await fsp.chmod(harness.layout.configRoot, 0o775);

    await expect(harness.operator.install()).rejects.toThrow(
      /config root must not be writable by group or other users/,
    );
    expect((await fsp.stat(harness.layout.configRoot)).mode & 0o777).toBe(
      0o775,
    );
  });

  it('rejects a shell XDG unit path the live user manager does not search', async () => {
    const harness = await createHarness({
      managerUnitPaths: ['/home/example/.config/systemd/user'],
    });

    await expect(harness.operator.install()).rejects.toThrow(
      /does not search Wharfie's fixed unit directory/,
    );
    await expect(fsp.stat(harness.layout.serviceRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fsp.stat(harness.layout.unitPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(harness.calls).not.toEqual(
      expect.arrayContaining([
        {
          command: 'systemctl',
          args: ['--user', 'enable', 'wharfie-service-demo.service'],
        },
      ]),
    );
  });

  it('rechecks a fresh account-home unit directory after manager reload', async () => {
    const harness = await createHarness({
      managerUnitPaths: ['/run/systemd/user'],
      managerDiscoversUnitPathAfterReload: true,
    });

    await expect(harness.operator.install()).resolves.toMatchObject({
      action: 'install',
      health: 'healthy',
    });
    expect(
      harness.calls.filter(
        (/** @type {{args: string[]}} */ call) =>
          call.args[1] === 'show' && call.args.includes('--property=UnitPath'),
      ),
    ).toHaveLength(3);
  });

  it('allows an unknown unit name before publishing the first unit', async () => {
    const harness = await createHarness({ unitInitiallyUnknown: true });

    await expect(harness.operator.install()).resolves.toMatchObject({
      action: 'install',
      health: 'healthy',
    });
  });

  it('reloads a stale manager cache while the unit name is still unknown', async () => {
    const harness = await createHarness({ unitInitiallyUnknown: true });
    harness.state.needDaemonReload = true;

    await expect(harness.operator.install()).resolves.toMatchObject({
      action: 'install',
      health: 'healthy',
    });
    expect(harness.calls).toEqual(
      expect.arrayContaining([
        { command: 'systemctl', args: ['--user', 'daemon-reload'] },
      ]),
    );
  });

  it('fails closed when exact unit preflight loses the manager', async () => {
    const harness = await createHarness();
    harness.state.failUnitShow = true;

    await expect(harness.operator.install()).rejects.toThrow(
      /unit preflight unavailable/,
    );
    await expect(fsp.stat(harness.layout.serviceRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('rejects a foreign effective unit before staging or enabling install', async () => {
    const harness = await createHarness({
      managerFragmentPath: '/etc/systemd/user/wharfie-service-demo.service',
    });

    await expect(harness.operator.install()).rejects.toThrow(
      /effective manager wiring exists/,
    );
    await expect(fsp.stat(harness.layout.serviceRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fsp.stat(harness.layout.unitPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(harness.state.active).toBe(false);
    expect(harness.calls).not.toEqual(
      expect.arrayContaining([
        {
          command: 'systemctl',
          args: ['--user', 'enable', 'wharfie-service-demo.service'],
        },
      ]),
    );
  });

  it('rejects conflicting fixed-unit bytes before selecting a release', async () => {
    const harness = await createHarness();
    await fsp.mkdir(path.dirname(harness.layout.unitPath), {
      recursive: true,
      mode: 0o700,
    });
    await fsp.writeFile(
      harness.layout.unitPath,
      '[Unit]\nDescription=foreign unit\n',
      { mode: 0o600 },
    );
    harness.state.needDaemonReload = true;

    await expect(harness.operator.install()).rejects.toThrow(
      /fixed unit wiring exists/,
    );
    await expect(fsp.readFile(harness.layout.unitPath, 'utf8')).resolves.toBe(
      '[Unit]\nDescription=foreign unit\n',
    );
    await expect(fsp.lstat(harness.layout.currentLink)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      fsp.stat(harness.layout.installationPath),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(harness.calls).not.toEqual(
      expect.arrayContaining([
        {
          command: 'systemctl',
          args: ['--user', 'enable', 'wharfie-service-demo.service'],
        },
      ]),
    );
  });

  it('refuses managed symlink redirection and foreign ownership', async () => {
    const linked = await createHarness();
    const redirect = path.join(linked.root, 'redirect');
    await fsp.mkdir(linked.dataRoot, { recursive: true });
    await fsp.mkdir(redirect);
    await fsp.symlink(
      redirect,
      path.join(linked.dataRoot, 'applications'),
      'dir',
    );

    await expect(linked.operator.install()).rejects.toThrow(
      /applications root must be a real directory/,
    );

    const foreign = await createHarness({ filesystemUid: 999_999 });
    await expect(foreign.operator.install()).rejects.toThrow(
      /must be owned by the service user/,
    );
  });

  it('tightens app-owned roots without rewriting shared config permissions', async () => {
    const harness = await createHarness();
    await fsp.mkdir(harness.dataRoot, { recursive: true, mode: 0o775 });
    await fsp.chmod(harness.dataRoot, 0o775);
    await fsp.mkdir(path.dirname(harness.layout.unitPath), {
      recursive: true,
      mode: 0o755,
    });
    const sharedDirectories = [
      harness.configRoot,
      path.join(harness.configRoot, 'systemd'),
      path.dirname(harness.layout.unitPath),
    ];
    for (const directory of sharedDirectories) {
      await fsp.chmod(directory, 0o755);
    }

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'absent',
      installation: { state: 'absent' },
      wiring: {
        state: 'absent',
        unitFile: 'absent',
        effectiveUnit: 'absent',
        cleanupPending: false,
      },
    });

    const managedDirectories = [
      harness.dataRoot,
      path.dirname(harness.layout.serviceRoot),
      harness.layout.serviceRoot,
      harness.layout.stateRoot,
      harness.layout.controlPath,
      harness.layout.applicationStatePath,
    ];
    for (const directory of managedDirectories) {
      await fsp.mkdir(directory, { recursive: true, mode: 0o775 });
      await fsp.chmod(directory, 0o775);
    }
    await expect(harness.operator.install()).resolves.toMatchObject({
      outcome: 'target-active',
      health: 'healthy',
    });
    for (const directory of managedDirectories) {
      expect((await fsp.stat(directory)).mode & 0o777).toBe(0o700);
    }
    for (const directory of sharedDirectories) {
      expect((await fsp.stat(directory)).mode & 0o777).toBe(0o755);
    }
  });

  it('refuses start when persistent unit enablement was removed', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await harness.operator.stop();
    harness.state.enabled = false;

    await expect(harness.operator.start()).rejects.toThrow(
      /no longer enabled.*service install/,
    );
    expect(harness.state.active).toBe(false);
  });

  it('controls graceful stop, start, and restart through argv-only systemctl calls', async () => {
    const harness = await createHarness();
    await harness.operator.install();

    await expect(harness.operator.stop()).resolves.toMatchObject({
      action: 'stop',
      outcome: 'stopped',
      health: 'stopped',
    });
    await expect(harness.operator.start()).resolves.toMatchObject({
      action: 'start',
      outcome: 'started',
      health: 'healthy',
    });
    await expect(harness.operator.restart()).resolves.toMatchObject({
      action: 'restart',
      outcome: 'restarted',
      health: 'healthy',
    });
    expect(harness.calls).toEqual(
      expect.arrayContaining([
        {
          command: 'systemctl',
          args: ['--user', 'stop', 'wharfie-service-demo.service'],
        },
        {
          command: 'systemctl',
          args: ['--user', 'start', 'wharfie-service-demo.service'],
        },
        {
          command: 'systemctl',
          args: ['--user', 'restart', 'wharfie-service-demo.service'],
        },
      ]),
    );
  });

  it('stops systemd even when durable runtime state is unavailable', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    harness.state.runtimeMode = 'unavailable';

    await expect(harness.operator.stop()).resolves.toMatchObject({
      action: 'stop',
      outcome: 'stopped',
      health: 'degraded',
    });
    expect(harness.state.active).toBe(false);
  });

  it('refuses to start a changed current selection and reports invalid integrity', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await harness.operator.stop();
    await fsp.unlink(harness.layout.currentLink);
    await fsp.symlink(
      'releases/not-the-installed-artifact',
      harness.layout.currentLink,
    );

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      integrity: { status: 'invalid' },
    });
    await expect(harness.operator.start()).rejects.toThrow(
      /current selection was changed/,
    );
  });

  it('refuses to start a changed fixed unit and exposes invalid integrity', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await harness.operator.stop();
    const unit = await fsp.readFile(harness.layout.unitPath, 'utf8');
    await fsp.writeFile(
      harness.layout.unitPath,
      unit.replace('Restart=on-failure', 'Restart=no'),
    );

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      integrity: { status: 'invalid' },
    });
    await expect(harness.operator.start()).rejects.toThrow(/unit was changed/);
  });

  it('rejects a different effective unit or any systemd drop-in', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await harness.operator.stop();
    harness.state.fragmentPath =
      '/etc/systemd/user/wharfie-service-demo.service';

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      integrity: { status: 'invalid' },
    });
    await expect(harness.operator.start()).rejects.toThrow(
      /different unit or additional drop-ins/,
    );

    harness.state.fragmentPath = harness.layout.unitPath;
    harness.state.dropInPaths =
      '/etc/systemd/user/wharfie-service-demo.service.d/override.conf';
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      integrity: { status: 'invalid' },
    });
    await expect(harness.operator.start()).rejects.toThrow(
      /different unit or additional drop-ins/,
    );
  });

  it.each(/** @type {const} */ (['stop', 'uninstall']))(
    '%s clears an existing or newly failed unit, then independently proves inactivity',
    async (action) => {
      for (const alreadyFailed of [true, false]) {
        const h = await createHarness();
        // Filesystem verification between show and reset must not consume
        // the fixture's 2ms simulated budget. Deadline tests advance it below.
        const operator = h.createOperatorForTarget(TARGET, {
          monotonicNow: () => h.state.now,
        });
        await operator.install();
        if (alreadyFailed) h.state.systemdMode = 'failed';
        else h.state.exitFailedOnStopOnce = true;
        await expect(operator[action]()).resolves.toMatchObject({
          outcome: action === 'stop' ? 'stopped' : 'uninstalled',
        });
        expect(h.state.active).toBe(false);
        await operator[action]();
        expect(
          h.calls.filter(
            (/** @type {{args:string[]}} */ { args }) =>
              args[1] === 'reset-failed',
          ),
        ).toEqual([
          {
            command: 'systemctl',
            args: ['--user', 'reset-failed', h.layout.unitName],
          },
        ]);
      }
    },
    15_000,
  );

  it('refuses reset-failed when the effective unit changes during disable', async () => {
    const h = await createHarness();
    await h.operator.install();
    h.state.systemdMode = 'failed';
    const execute = h.execute.getMockImplementation();
    h.execute.mockImplementation(
      async (/** @type {string} */ command, /** @type {string[]} */ args) => {
        const result = await execute(command, args);
        if (args[1] === 'disable') h.state.dropInPaths = '/foreign.conf';
        return result;
      },
    );
    await expect(h.operator.uninstall()).rejects.toThrow(
      /Cannot reset failure/,
    );
    expect(
      h.calls.some(
        (/** @type {{args:string[]}} */ { args }) => args[1] === 'reset-failed',
      ),
    ).toBe(false);
    await expect(fsp.stat(h.layout.unitPath)).resolves.toBeDefined();
  });

  it('preserves the failed stop observation when the post-reset status query exhausts its last millisecond', async () => {
    const h = await createHarness();
    await h.operator.install();
    h.state.exitFailedOnStopOnce = true;
    const execute = h.execute.getMockImplementation();
    let clock = 0;
    let reset = false;
    const expired = jest.fn();
    const operator = h.createOperatorForTarget(TARGET, {
      execute: async (
        /** @type {string} */ command,
        /** @type {string[]} */ args,
        /** @type {{timeoutMs:number}} */ limit,
      ) => {
        if (reset && args[1] === 'show') {
          expired(limit.timeoutMs);
          clock += 5;
          throw new Error('systemctl timed out.');
        }
        if (args[1] === 'reset-failed') {
          clock += 59_999;
          reset = true;
        }
        return await execute(command, args);
      },
      monotonicNow: () => clock,
      stopTimeoutMs: 60_000,
    });
    await expect(operator.stop()).rejects.toMatchObject({
      code: 'systemd-user-service-stop-timeout',
      status: { activeState: 'failed', mainPid: 0 },
    });
    expect(expired.mock.calls).toEqual([[1]]);
  });

  it.each(/** @type {const} */ (['start', 'converge', 'stop']))(
    '%s preserves the last full observation when systemctl exhausts the final millisecond',
    async (action) => {
      const h = await createHarness();
      await h.operator.converge();
      h.state.runtimeMode = 'starting';
      const execute = h.execute.getMockImplementation();
      let clock = 0;
      let delay = action === 'stop' ? 139 : 149;
      const expired = jest.fn();
      const operator = h.createOperatorForTarget(TARGET, {
        execute: async (
          /** @type {string} */ command,
          /** @type {string[]} */ args,
          /** @type {{timeoutMs:number}} */ limit,
        ) => {
          clock += 5;
          if (limit?.timeoutMs < 5) {
            expired(command, limit.timeoutMs);
            throw new Error(`${command} timed out.`);
          }
          if (args[1] === 'stop') return { stdout: '', stderr: '' };
          return await execute(command, args);
        },
        monotonicNow: () => clock,
        wait: async (/** @type {number} */ ms) => {
          clock += ms + delay;
          delay = 0;
        },
        pollIntervalMs: 200,
        startTimeoutMs: 60_000,
        stopTimeoutMs: 60_000,
      });
      await expect(operator[action]()).rejects.toMatchObject(
        action === 'stop'
          ? {
              code: 'systemd-user-service-stop-timeout',
              status: { activeState: 'active' },
            }
          : {
              code: 'systemd-user-service-health-timeout',
              status: { health: 'starting' },
            },
      );
      expect(expired.mock.calls).toEqual([['systemctl', 1]]);
    },
    30_000,
  );

  it.each(/** @type {const} */ (['start', 'converge', 'stop']))(
    '%s reports the last observation without polling past its deadline',
    async (action) => {
      const h = await createHarness();
      await h.operator.converge();
      h.state.runtimeMode = 'starting';
      let clock = 0;
      const execute = h.execute.getMockImplementation();
      const operator = h.createOperatorForTarget(TARGET, {
        execute: async (
          /** @type {string} */ command,
          /** @type {string[]} */ args,
          /** @type {{timeoutMs: number}} */ limit,
        ) => {
          clock += 5;
          if (limit?.timeoutMs < 5) throw new Error(`${command} timed out.`);
          if (args[1] === 'stop') return { stdout: '', stderr: '' };
          return await execute(command, args);
        },
        monotonicNow: () => clock,
        wait: async (/** @type {number} */ ms) => {
          clock += ms;
        },
        pollIntervalMs: 200,
        startTimeoutMs: 600,
        stopTimeoutMs: 600,
      });
      await expect(operator[action]()).rejects.toMatchObject(
        action === 'stop'
          ? {
              code: 'systemd-user-service-stop-timeout',
              status: { activeState: 'active' },
            }
          : {
              code: 'systemd-user-service-health-timeout',
              status: { health: 'starting' },
            },
      );
    },
  );
});
