/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { jest } from '@jest/globals';
import { Command } from 'commander';

import { createProgram } from '../../src/cli/entry.js';

const binPath = fileURLToPath(new URL('../../bin/wharfie', import.meta.url));

/**
 * @param {string[]} args - CLI args.
 * @param {NodeJS.ProcessEnv} [env] - Extra environment variables.
 * @returns {import('node:child_process').SpawnSyncReturns<string>} - Spawn result.
 */
function runCli(args, env = {}) {
  return spawnSync(process.execPath, [binPath, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      WHARFIE_DISABLE_UPDATE_CHECK: '1',
      ...env,
    },
  });
}

/**
 * @param {import('node:child_process').SpawnSyncReturns<string>} result - Spawn result.
 * @returns {string} - Combined stdout/stderr.
 */
function collectOutput(result) {
  return `${result.stdout ?? ''}${result.stderr ?? ''}`;
}

/**
 * Collect a Commander tree in stable depth-first order.
 * @param {Command} root - Program or command group root.
 * @returns {Command[]} - Root plus every descendant.
 */
function collectCommandTree(root) {
  return [
    root,
    ...root.commands.flatMap((command) => collectCommandTree(command)),
  ];
}

/**
 * Require every child in a Commander tree to name its actual owning parent.
 * @param {Command} root - Program or command group root.
 * @returns {void}
 */
function expectExactCommandParents(root) {
  for (const child of root.commands) {
    expect(child.parent).toBe(root);
    expectExactCommandParents(child);
  }
}

describe('CLI entrypoint', () => {
  (process.geteuid?.() ? test : test.skip)(
    "first use as simulated root creates no CLI paths in another user's home",
    () => {
      const home = mkdtempSync(path.join(os.tmpdir(), 'wharfie-cli-home-'));
      const entry = new URL('../../src/cli/entry.js', import.meta.url).href;
      try {
        const result = spawnSync(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `const { createProgram } = await import(${JSON.stringify(entry)});
             process.geteuid = () => 0;
             const program = createProgram();
             program.command('probe').action(() => { throw new Error('action reached'); });
             try { await program.parseAsync(['node', 'wharfie', 'probe']); }
             catch (error) { console.log(JSON.stringify({ code: error.code, message: error.message })); }`,
          ],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              NODE_ENV: 'development',
              HOME: home,
              TMPDIR: home,
              CONFIG_DIR: '',
              XDG_DATA_HOME: '',
              XDG_CONFIG_HOME: '',
              XDG_STATE_HOME: '',
            },
          },
        );
        expect(result.status).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({
          code: 'local-store-lock',
          message: expect.stringContaining(
            `belongs to uid ${lstatSync(home).uid}`,
          ),
        });
        expect(readdirSync(home)).toEqual([]);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test('prints top-level help and only lists the supported command surface', () => {
    const result = runCli(['--help']);
    const output = collectOutput(result);

    expect(result.status).toBe(0);
    expect(output).toMatch(/Usage: wharfie/i);
    expect(output).toMatch(/app/);
    expect(output).toMatch(/ops/);
    expect(output).not.toMatch(/build-self/);
    expect(output).not.toMatch(/^\s+config\b/m);
    expect(output).not.toMatch(/^\s+init\b/m);
    expect(output).not.toMatch(/^\s+list\b/m);
    expect(output).not.toMatch(/^\s+deployment\b/m);
    expect(output).not.toMatch(/^\s+project\b/m);
    expect(output).not.toMatch(/^\s+utils\b/m);
  });

  test('prints help and exits non-zero when no command is provided', () => {
    const result = runCli([]);
    const output = collectOutput(result);

    expect(result.status).toBe(1);
    expect(output).toMatch(/Usage: wharfie/i);
  });

  test('registers the supported top-level commands', () => {
    const program = createProgram();

    expect(program.commands.map((command) => command.name())).toEqual([
      'app',
      'ops',
    ]);
  });

  test('builds fully isolated source command trees with exact parents', () => {
    const firstProgram = createProgram();
    const secondProgram = createProgram();
    const firstTree = collectCommandTree(firstProgram);
    const secondTree = collectCommandTree(secondProgram);
    const firstCommands = new Set(firstTree);
    const firstApp = firstProgram.commands.find(
      (command) => command.name() === 'app',
    );
    const secondApp = secondProgram.commands.find(
      (command) => command.name() === 'app',
    );

    expect(secondTree.map((command) => command.name())).toEqual(
      firstTree.map((command) => command.name()),
    );
    expect(secondTree.every((command) => !firstCommands.has(command))).toBe(
      true,
    );
    expectExactCommandParents(firstProgram);
    expectExactCommandParents(secondProgram);
    expect(firstApp?.description()).toBe(
      'Local application manifest, execution, and packaging commands',
    );
    expect(secondApp).not.toBe(firstApp);
  });

  test('keeps source hooks, config, mutation, and parsing bound to their owning root', async () => {
    /** @type {string[]} */
    const calls = [];
    const originalConfigDir = process.env.CONFIG_DIR;
    const firstConfig = path.join(process.cwd(), '.wharfie-first-config');
    const secondConfig = path.join(process.cwd(), '.wharfie-second-config');
    const firstProgram = createProgram({
      pathsModule: {
        config: firstConfig,
        createWharfiePaths: async () => {
          calls.push('first-paths');
        },
      },
    });
    const firstApp = firstProgram.commands.find(
      (command) => command.name() === 'app',
    );
    if (!firstApp) throw new Error('First source app command is missing.');
    firstApp.addCommand(
      new Command('ownership-probe').action(() => {
        calls.push(`first-action:${process.env.CONFIG_DIR}`);
      }),
    );

    const secondProgram = createProgram({
      pathsModule: {
        config: secondConfig,
        createWharfiePaths: async () => {
          calls.push('second-paths');
        },
      },
    });
    const secondApp = secondProgram.commands.find(
      (command) => command.name() === 'app',
    );

    try {
      expect(
        secondApp?.commands.some(
          (command) => command.name() === 'ownership-probe',
        ),
      ).toBe(false);
      await firstProgram.parseAsync([
        'node',
        'wharfie',
        'app',
        'ownership-probe',
      ]);

      expect(calls).toEqual(['first-paths', `first-action:${firstConfig}`]);
      expect(process.env.CONFIG_DIR).toBe(firstConfig);
      expect(firstApp.parent).toBe(firstProgram);
      expect(secondApp?.parent).toBe(secondProgram);
    } finally {
      if (originalConfigDir === undefined) {
        delete process.env.CONFIG_DIR;
      } else {
        process.env.CONFIG_DIR = originalConfigDir;
      }
    }
  });

  test('awaits async preAction work before parseAsync resolves', async () => {
    /** @type {string[]} */
    const order = [];
    const originalConfigDir = process.env.CONFIG_DIR;

    const program = createProgram({
      pathsModule: {
        config: path.join(process.cwd(), '.wharfie-test-config'),
        createWharfiePaths: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          order.push('paths');
        },
      },
    });

    program.addCommand(
      new Command('probe').action(async () => {
        expect(process.env.CONFIG_DIR).toBe(
          path.join(process.cwd(), '.wharfie-test-config'),
        );
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push('action');
      }),
    );

    try {
      await program.parseAsync(['node', 'wharfie', 'probe']);
      order.push('after-parse');

      expect(order).toEqual(['paths', 'action', 'after-parse']);
    } finally {
      if (originalConfigDir === undefined) {
        delete process.env.CONFIG_DIR;
      } else {
        process.env.CONFIG_DIR = originalConfigDir;
      }
    }
  });

  test('skips preAction path creation only for app init', async () => {
    /** @type {string[]} */
    const calls = [];
    const originalConfigDir = process.env.CONFIG_DIR;
    const originalCwd = process.cwd();
    const originalExitCode = process.exitCode;
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'wharfie-entry-init-'));
    const testConfig = path.join(tempDir, 'config');
    writeFileSync(
      path.join(tempDir, 'package.json'),
      JSON.stringify({ name: 'probe-cli', type: 'module', bin: 'cli.js' }),
    );
    writeFileSync(path.join(tempDir, 'cli.js'), 'export function main() {}\n');

    const program = createProgram({
      pathsModule: {
        config: testConfig,
        createWharfiePaths: async () => {
          calls.push('paths');
        },
      },
    });
    program.addCommand(
      new Command('init').action(() => {
        calls.push(`other-init:${process.env.CONFIG_DIR}`);
      }),
    );

    const stdoutSpy = jest
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    try {
      delete process.env.CONFIG_DIR;
      process.chdir(tempDir);
      await program.parseAsync(['node', 'wharfie', 'app', 'init', '--print']);
      expect(calls).toEqual([]);
      expect(process.env.CONFIG_DIR).toBeUndefined();

      await program.parseAsync(['node', 'wharfie', 'init']);
      expect(calls).toEqual(['paths', `other-init:${testConfig}`]);
      expect(process.env.CONFIG_DIR).toBe(testConfig);
    } finally {
      stdoutSpy.mockRestore();
      process.chdir(originalCwd);
      process.exitCode = originalExitCode;
      if (originalConfigDir === undefined) {
        delete process.env.CONFIG_DIR;
      } else {
        process.env.CONFIG_DIR = originalConfigDir;
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('runs app init without blocking on an open non-TTY stdin pipe', async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'wharfie-entry-stdin-'));
    const configDir = path.join(tempDir, 'config');
    writeFileSync(
      path.join(tempDir, 'package.json'),
      JSON.stringify({ name: 'probe-cli', type: 'module', bin: 'cli.js' }),
    );
    writeFileSync(path.join(tempDir, 'cli.js'), 'export function main() {}\n');

    try {
      const result = await new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [binPath, 'app', 'init', '--print'],
          {
            cwd: tempDir,
            stdio: ['pipe', 'pipe', 'pipe'],
            env: {
              HOME: tempDir,
              CONFIG_DIR: configDir,
              PATH: process.env.PATH,
              WHARFIE_DISABLE_UPDATE_CHECK: '1',
            },
          },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => {
          stdout += String(chunk);
        });
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
        });
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error('wharfie app init blocked waiting for stdin EOF'));
        }, 15_000);
        child.on('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.on('exit', (code) => {
          clearTimeout(timer);
          resolve({ code, stdout, stderr });
        });
      });

      expect(result).toEqual({
        code: 0,
        stdout: expect.stringContaining("id: 'probe-cli'"),
        stderr: '',
      });
      expect(existsSync(configDir)).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 30_000);
});
