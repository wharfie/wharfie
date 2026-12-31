import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
} from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { isatty } from 'node:tty';

import { NATIVE_JSON_MAX_BYTES, parseNativeJson } from './native-json.js';
import { withNativeProgram } from './native-program.js';

const MODE_VARIABLE = 'WHARFIE_NATIVE_MODE';
const MAPPING_TIMEOUT_MS = 10_000;
/** @type {NodeJS.Signals[]} */
const FORWARDED_SIGNALS = [
  'SIGHUP',
  'SIGINT',
  'SIGQUIT',
  'SIGTERM',
  'SIGUSR1',
  'SIGUSR2',
];
const KEYBOARD_SIGNALS = new Set(['SIGINT', 'SIGQUIT']);
const SIGNALS_IGNORED_BY_NODE = new Set(['SIGPIPE', 'SIGXFSZ']);
const DESCRIPTOR_PATH = /\/(?:dev|proc\/self)\/fd\/(\d{1,3})$/u;

/**
 * Check whether a descriptor can be passed to a child without starting one.
 * @param {number} descriptor - Open descriptor number.
 * @returns {boolean} - Whether spawn accepts the descriptor.
 */
function canInheritDescriptor(descriptor) {
  /** @type {('inherit'|'ignore')[]} */
  const stdio = ['ignore', 'ignore', 'ignore'];
  while (stdio.length <= descriptor) stdio.push('ignore');
  stdio[descriptor] = 'inherit';
  return (
    /** @type {NodeJS.ErrnoException | undefined} */ (
      spawnSync('/dev/null', [], { stdio }).error
    )?.code !== 'EBADF'
  );
}

/**
 * Start a program with the descriptors that its arguments name. Shells hand
 * over the pipe of a process substitution as a path such as /dev/fd/63, but
 * Node closes every descriptor after the standard streams.
 * @param {string} executable - Verified program.
 * @param {string[]} args - Application arguments.
 * @param {NodeJS.ProcessEnv} env - Program environment.
 * @param {('inherit'|'pipe'|'ignore')[]} streams - Standard streams.
 * @returns {import('node:child_process').ChildProcess} - Started program.
 */
function startProgram(executable, args, env, streams) {
  const options = { argv0: process.argv0, env };
  const stdio = [...streams];
  /** @type {Set<number>} */
  const descriptors = new Set();
  for (const argument of args) {
    const descriptor = Number(DESCRIPTOR_PATH.exec(argument)?.[1] ?? 0);
    if (descriptor < streams.length || descriptors.has(descriptor)) continue;
    try {
      fstatSync(descriptor);
    } catch {
      continue; // The program reports a descriptor that is not open.
    }
    descriptors.add(descriptor);
    while (stdio.length <= descriptor) stdio.push('ignore');
    stdio[descriptor] = 'inherit';
  }
  try {
    return spawn(executable, args, { ...options, stdio });
  } catch (error) {
    // The caller never opened it: the number belongs to Node's event loop,
    // which macOS cannot pass on. Keep every passable descriptor.
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EBADF') {
      throw error;
    }
    if (descriptors.size > 1) {
      for (const descriptor of descriptors) {
        if (!canInheritDescriptor(descriptor)) stdio[descriptor] = 'ignore';
      }
      try {
        return spawn(executable, args, { ...options, stdio });
      } catch (retryError) {
        if (
          /** @type {NodeJS.ErrnoException} */ (retryError).code !== 'EBADF'
        ) {
          throw retryError;
        }
      }
    }
    return spawn(executable, args, { ...options, stdio: streams });
  }
}

/**
 * Check whether this process is attached to a controlling terminal that
 * delivers keyboard signals to the whole foreground process group.
 * A detached process can still inherit a TTY on stderr without having one.
 * @returns {boolean} - Whether keyboard signals reach the child directly.
 */
function hasControllingTerminal() {
  if (![0, 1, 2].some((descriptor) => isatty(descriptor))) return false;
  try {
    closeSync(
      openSync('/dev/tty', fsConstants.O_RDONLY | fsConstants.O_NOCTTY),
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Run a private copy of the program while passing on signals sent to this
 * process alone. Listen before writing the copy: a signal that ended this
 * process early would leave the copy behind, or a program without its host.
 *
 * A terminal already delivers Ctrl-C and Ctrl-\ to both processes. Forwarding
 * those as well would turn one key press into two, which many programs treat
 * as a demand to stop without cleaning up.
 * @param {import('./native-program.js').NativeProgram} program - Embedded CLI.
 * @param {(executable: string) => import('node:child_process').ChildProcess} start - Start the verified copy.
 * @returns {Promise<{status: number | null, signal: NodeJS.Signals | null, received: NodeJS.Signals | undefined}>} - Exit and first signal seen here.
 */
async function runProgram(program, start) {
  const interactive = hasControllingTerminal();
  /** @type {import('node:child_process').ChildProcess | undefined} */
  let child;
  /** @type {NodeJS.Signals | undefined} */
  let received;
  const listeners = FORWARDED_SIGNALS.map((name) => {
    const listener = () => {
      received ??= name;
      if (!interactive || !KEYBOARD_SIGNALS.has(name)) child?.kill(name);
    };
    process.on(name, listener);
    return { name, listener };
  });
  try {
    return await withNativeProgram(program, tmpdir(), async (executable) => {
      if (received) return { status: null, signal: received, received };
      try {
        child = start(executable);
        const [status, signal] = await once(child, 'close');
        return { status, signal, received };
      } catch (error) {
        throw createLaunchError(error);
      }
    });
  } finally {
    for (const { name, listener } of listeners) process.off(name, listener);
  }
}

/**
 * End this process as the program ended, so a caller sees the same signal.
 * @param {NodeJS.Signals} signal - Signal that ended the program.
 */
function endWithSignal(signal) {
  process.exitCode = 128 + constants.signals[signal];
  if (SIGNALS_IGNORED_BY_NODE.has(signal)) {
    // Removing the last listener restores the default action.
    const listener = () => {};
    process.on(signal, listener);
    process.off(signal, listener);
  }
  process.kill(process.pid, signal);
}

/**
 * @param {unknown} error - Launch failure.
 * @returns {Error} - Diagnostic without the private program path.
 */
function createLaunchError(error) {
  const code = /** @type {NodeJS.ErrnoException} */ (error)?.code;
  return new Error(
    `Could not start the native program${code ? ` (${code})` : ''}. Check that TMPDIR allows programs to run.`,
  );
}

/**
 * Run the application's ordinary command with the caller's arguments,
 * environment, directory and standard streams.
 * @param {import('./native-program.js').NativeProgram} program - Embedded CLI.
 * @param {string[]} argv - Node-style packaged arguments.
 * @returns {Promise<void>} - Settles after the exit status is mirrored.
 */
export async function runNativeCli(program, argv) {
  const args = argv.slice(2);
  const env = { ...process.env };
  delete env[MODE_VARIABLE];
  const { status, signal } = await runProgram(program, (executable) =>
    startProgram(executable, args, env, ['inherit', 'inherit', 'inherit']),
  );
  if (signal) endWithSignal(signal);
  else process.exitCode = status ?? 1;
}

/**
 * Ask the application's program to turn its own arguments into workflow input.
 * Its diagnostics stay on the caller's stderr. Nothing is submitted unless it
 * exits successfully with exactly one JSON value on stdout.
 * @param {import('./native-program.js').NativeProgram} program - Embedded CLI.
 * @param {string[]} args - Application arguments without operator options.
 * @returns {Promise<any>} - Workflow input.
 */
export async function mapNativeInput(program, args) {
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  let failure = '';
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const outcome = await runProgram(program, (executable) => {
    const child = startProgram(
      executable,
      args,
      { ...process.env, [MODE_VARIABLE]: 'map' },
      ['ignore', 'pipe', 'inherit'],
    );
    const stop = (/** @type {string} */ reason) => {
      failure ||= reason;
      child.kill('SIGKILL');
      // A descendant could otherwise hold the pipe open.
      child.stdout?.destroy();
    };
    timer = setTimeout(
      () => stop(`took longer than ${MAPPING_TIMEOUT_MS / 1000} seconds`),
      MAPPING_TIMEOUT_MS,
    );
    child.stdout?.on('data', (/** @type {Buffer} */ chunk) => {
      size += chunk.length;
      if (size > NATIVE_JSON_MAX_BYTES) stop('wrote more than 1 MiB');
      else chunks.push(chunk);
    });
    return child;
  }).finally(() => clearTimeout(timer));
  if (outcome.received) endWithSignal(outcome.received);
  if (outcome.signal) failure ||= `ended with ${outcome.signal}`;
  if (outcome.status) failure ||= `exited with status ${outcome.status}`;
  if (outcome.received || failure) {
    throw new Error(
      `The native program did not map its arguments to workflow input: it ${failure || `received ${outcome.received}`}.`,
    );
  }
  return parseNativeJson(Buffer.concat(chunks), 'Native workflow input');
}
