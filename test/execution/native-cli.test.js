import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { prepareApplicationRevision } from '../../src/packaging/revision/compile-application-revision.js';
import { loadApp } from '../../src/packaging/revision/load-app.js';
import {
  compileNativeProgram,
  hasCompiler,
} from '../helpers/native-program.js';

jest.setTimeout(60_000);

const describeCompiled = hasCompiler() ? describe : describe.skip;

describeCompiled('native command adapter', () => {
  /** @type {string} */
  let root;
  /** @type {string} */
  let temporary;
  /** @type {string} */
  let adapter;
  /** @type {string} */
  let runner;
  /** @type {Awaited<ReturnType<typeof prepareApplicationRevision>>} */
  let prepared;

  beforeAll(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(tmpdir(), 'wharfie-native-cli-')),
    );
    temporary = path.join(root, 'tmp');
    const dir = path.join(root, 'app');
    await fs.mkdir(dir);
    await fs.mkdir(temporary, { mode: 0o700 });
    compileNativeProgram(path.join(dir, 'program'));
    await fs.writeFile(
      path.join(dir, 'wharfie.app.json'),
      JSON.stringify({
        kind: 'wharfie.native-app',
        schemaVersion: 1,
        app: { id: 'native-cli' },
        target: {
          platform: process.platform,
          architecture: process.arch,
          ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
        },
        cli: { entrypoint: { kind: 'native', path: './program' } },
      }),
    );
    prepared = await prepareApplicationRevision(await loadApp({ dir }));
    adapter = path.join(prepared.appDir, prepared.manifest.cli.entrypoint.path);
    await fs.rm(path.join(dir, 'program'));
    runner = path.join(root, 'runner.mjs');
    await fs.writeFile(
      runner,
      `const [node, , file, role, ...args] = process.argv;
const adapter = await import(file);
if (process.env.INTERRUPT) {
  // Runs between the adapter's own steps, so it sees the first one.
  const { readdirSync } = await import('node:fs');
  const watch = () => {
    if (!readdirSync(process.env.TMPDIR).length) setImmediate(watch);
    else process.kill(process.pid, 'SIGTERM');
  };
  setImmediate(watch);
}
if (role === 'main') await adapter.main([node, file, ...args]);
else {
  try {
    process.stdout.write(JSON.stringify(await adapter.map(Object.freeze(args))));
  } catch (error) {
    process.stdout.write(error.message);
    process.exitCode = 1;
  }
}
`,
    );
  });

  beforeEach(async () => {
    await fs.rm(temporary, { recursive: true });
    await fs.mkdir(temporary, { mode: 0o700 });
  });

  afterAll(async () => {
    await prepared?.cleanup();
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  /**
   * @param {'main'|'map'} role - Adapter export.
   * @param {string[]} args - Application arguments.
   * @param {{input?: string | Buffer, file?: string, temporary?: string, extra?: number[], interrupt?: boolean}} [options] - Invocation changes, with extra descriptors from 3.
   */
  function run(role, args, options = {}) {
    return spawnSync(
      process.execPath,
      [runner, pathToFileURL(options.file ?? adapter).href, role, ...args],
      {
        cwd: root,
        env: {
          PATH: '',
          TMPDIR: options.temporary ?? temporary,
          WHARFIE_NATIVE_MODE: 'activity',
          ...(options.interrupt ? { INTERRUPT: '1' } : {}),
        },
        input: options.input ?? '',
        stdio: ['pipe', 'pipe', 'pipe', ...(options.extra ?? [])],
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
  }

  /** @param {string} command - Long-running program command. */
  async function start(command) {
    const child = spawn(
      process.execPath,
      [runner, pathToFileURL(adapter).href, 'main', command],
      {
        cwd: root,
        detached: true,
        env: { PATH: '', TMPDIR: temporary },
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    );
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => (output += chunk));
    const closed = once(child, 'close');
    while (!output.includes('ready')) {
      await Promise.race([
        once(child.stdout, 'data'),
        closed.then(() => {
          throw new Error('The program ended before it was ready.');
        }),
      ]);
    }
    return { child, closed, output: () => output };
  }

  it('passes arguments, directory and streams through unchanged', async () => {
    const args = ['two words', '', 'λ', '--', '--help', '$HOME', 'a\nb', '"\\'];
    const result = run('main', args);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual({
      variant: 'one',
      args,
      cwd: root,
      mode: null,
    });
    const copied = run('main', ['cat'], { input: 'first\0second' });
    expect(copied).toMatchObject({
      status: 0,
      stdout: 'first\0second',
      stderr: 'done\n',
    });
    await expect(fs.readdir(temporary)).resolves.toEqual([]);
  });

  it.each([0, 1, 7, 255])('exits with status %i', (status) => {
    expect(run('main', ['exit', String(status)])).toMatchObject({
      status,
      signal: null,
    });
  });

  it.each(
    /** @type {NodeJS.Signals[]} */ ([
      'SIGTERM',
      'SIGINT',
      'SIGPIPE',
      'SIGKILL',
    ]),
  )('ends with %s when the program does', async (signal) => {
    expect(
      run('main', ['raise', String(constants.signals[signal])]),
    ).toMatchObject({ status: null, signal });
    await expect(fs.readdir(temporary)).resolves.toEqual([]);
  });

  it.each(/** @type {NodeJS.Signals[]} */ (['SIGTERM', 'SIGINT']))(
    'forwards %s once and keeps the status the program chose',
    async (signal) => {
      const { child, closed, output } = await start('wait');
      child.kill(signal);
      await expect(closed).resolves.toEqual([7, null]);
      expect(output()).toBe('ready\nsignals 1\n');
      await expect(fs.readdir(temporary)).resolves.toEqual([]);
    },
  );

  it('lets a terminal deliver Ctrl-C to the program once', async () => {
    const program = path.join(root, 'terminal');
    compileNativeProgram(program);
    const { status, stdout } = spawnSync(
      program,
      [
        ...['terminal', process.execPath, runner],
        ...[pathToFileURL(adapter).href, 'main', 'wait'],
      ],
      {
        env: { PATH: '', TMPDIR: temporary },
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    expect(stdout).toContain('signals 1\r\n');
    expect(status).toBe(7);
  });

  it('forwards SIGINT when detached from a controlling terminal with a TTY stderr', async () => {
    const program = path.join(root, 'detached-tty');
    compileNativeProgram(program);
    const { status, stdout } = spawnSync(
      program,
      [
        ...['detached-tty', process.execPath, runner],
        ...[pathToFileURL(adapter).href, 'main', 'wait'],
      ],
      {
        env: { PATH: '', TMPDIR: temporary },
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    expect(stdout).toBe('ready\nsignals 1\n');
    expect(status).toBe(7);
    await expect(fs.readdir(temporary)).resolves.toEqual([]);
  });

  it.each(
    /** @type {['main'|'map', string][]} */ ([
      ['main', 'sleep'],
      ['map', 'map-wait'],
    ]),
  )(
    'cleans up when a signal arrives before the program starts: %s',
    async (role, command) => {
      const result = run(role, [command], { interrupt: true });
      expect(result).toMatchObject({ status: null, signal: 'SIGTERM' });
      await expect(fs.readdir(temporary)).resolves.toEqual([]);
    },
  );

  it('leaves the program and its private copy after SIGKILL', async () => {
    const { child, closed } = await start('sleep');
    child.kill('SIGKILL');
    // The program still holds stdout, so only the exit is observable.
    await once(child, 'exit');
    try {
      const [left, ...others] = await fs.readdir(temporary);
      expect(left).toMatch(/^wharfie-native-/u);
      expect(others).toEqual([]);
      const { mode } = await fs.stat(path.join(temporary, left));
      expect(mode & 0o777).toBe(0o700);
      await fs.rm(path.join(temporary, left), { recursive: true });
    } finally {
      process.kill(-Number(child.pid), 'SIGTERM');
      await closed;
    }
  });

  it.each(
    /** @type {['main'|'map', string][]} */ ([
      ['main', 'cat'],
      ['map', 'map-file'],
    ]),
  )(
    'passes on a descriptor named by an argument, as shells do for <(...): %s',
    async (role, command) => {
      const file = path.join(root, 'substituted');
      await fs.writeFile(file, '{"from":"shell"}');
      const handle = await fs.open(file);
      try {
        const options = { extra: [handle.fd] };
        const result = run(role, [command, '/dev/fd/3'], options);
        expect(result.stderr).toBe(role === 'main' ? 'done\n' : '');
        expect(result.stdout).toBe('{"from":"shell"}');
        const missing = run(role, [command, '/dev/fd/200'], options);
        expect(missing.status).toBe(1);
        expect(missing.stderr).toContain('/dev/fd/200: ');
      } finally {
        await handle.close();
      }
    },
  );

  it('starts the program when arguments name descriptors that Node opened', () => {
    const args = Array.from({ length: 30 }, (_, index) => `/dev/fd/${index}`);
    for (const role of /** @type {const} */ (['main', 'map'])) {
      const result = run(role, args);
      expect(result.stderr).toBe('');
      expect(JSON.parse(result.stdout).args).toEqual(args);
    }
  });

  it.each(
    /** @type {['main'|'map', string][]} */ ([
      ['main', 'cat'],
      ['map', 'map-file'],
    ]),
  )(
    'keeps caller descriptors when another argument names Node internal descriptors: %s',
    async (role, command) => {
      const file = path.join(root, 'substituted-with-internal-fds');
      await fs.writeFile(file, '{"from":"shell"}');
      const handle = await fs.open(file);
      const internal = Array.from(
        { length: 25 },
        (_, index) => `/dev/fd/${index + 4}`,
      );
      try {
        const result = run(role, [command, '/dev/fd/3', ...internal], {
          extra: [handle.fd],
        });
        expect(result.status).toBe(0);
        expect(result.stderr).toBe(role === 'main' ? 'done\n' : '');
        expect(result.stdout).toBe('{"from":"shell"}');
      } finally {
        await handle.close();
      }
    },
  );

  it('maps arguments to one JSON value in the caller directory', () => {
    const result = run('map', ['two words', '--flag']);
    expect(JSON.parse(result.stdout)).toEqual({
      variant: 'one',
      args: ['two words', '--flag'],
      cwd: root,
      mode: 'map',
    });
  });

  it.each([
    ['map-usage', 'exited with status 64', 'usage: program <name>\n'],
    ['map-crash', 'ended with SIGKILL', ''],
    ['map-flood', 'wrote more than 1 MiB', ''],
    ['map-wait', 'took longer than 10 seconds', ''],
    ['map-empty', 'must contain 1 to 1048576 bytes', ''],
    ['map-two', 'must be one strict UTF-8 JSON value', ''],
    ['map-duplicate', 'must be one strict UTF-8 JSON value', ''],
  ])('refuses input when mapping fails: %s', async (kind, message, stderr) => {
    const result = run('map', [kind]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(message);
    expect(result.stderr).toBe(stderr);
    await expect(fs.readdir(temporary)).resolves.toEqual([]);
  });

  it('verifies the stored program before starting it', async () => {
    const copy = path.join(root, 'changed');
    await fs.cp(path.dirname(adapter), copy, { recursive: true });
    await fs.chmod(copy, 0o700);
    const name = (await fs.readdir(copy)).find((file) =>
      /^[a-f0-9]{64}\.mjs$/u.test(file),
    );
    const file = path.join(copy, String(name));
    const source = await fs.readFile(file, 'utf8');
    await fs.chmod(file, 0o600);
    await fs.writeFile(
      file,
      source.replace(
        /"digest":"[a-f0-9]{64}"/u,
        `"digest":"${'0'.repeat(64)}"`,
      ),
    );
    const result = run('main', ['exit', '0'], {
      file: path.join(copy, path.basename(adapter)),
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Could not extract and verify');
    await expect(fs.readdir(temporary)).resolves.toEqual([]);
  });

  it('refuses a temporary directory that others can change', async () => {
    const shared = path.join(root, 'shared');
    const nested = path.join(shared, 'private');
    await fs.mkdir(shared);
    await fs.chmod(shared, 0o777);
    await fs.mkdir(nested, { mode: 0o700 });
    const refused = run('main', ['exit', '0'], { temporary: shared });
    expect(refused.stderr).toContain('Another user could replace files');
    const refusedNested = run('main', ['exit', '0'], { temporary: nested });
    expect(refusedNested.stderr).toContain('Another user could replace files');
    await fs.chmod(shared, 0o1777);
    expect(run('main', ['exit', '0'], { temporary: shared }).status).toBe(0);
    expect(run('main', ['exit', '0'], { temporary: nested }).status).toBe(0);
  });
});
