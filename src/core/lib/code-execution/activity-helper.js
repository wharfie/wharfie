import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const MAX_OUTPUT_BYTES = 512 * 1024;
const MAX_REQUEST_BYTES = 64 * 1024;
const FORCE_KILL_DELAY_MS = 1_500;
const STOP_TIMEOUT_MS = 5_000;
// Nothing interrupted the attempt, so its handler still gets this result. The
// leader kills the group itself; a slow host only needs longer to confirm it.
const CLOSE_TIMEOUT_MS = 60_000;

// A detached group leader, independent of both the JS worker and its host.
// Only the host writes the lease on stdin. EOF (including a host SIGKILL)
// triggers TERM, then KILL from *inside* the still-owned group. No later
// process signals a remembered PID. The command cannot inherit the lease,
// private status pipe (fd 3) or environment input (fd 4). Never interpolate
// authored values into this program.
//
// A native activity reads its host frames from fd 4 as stdin. Its mode is the
// whole environment: env -i also drops the variables a shell adds.
//
// The host learns that a command ended only from the status pipe, which the
// leader also holds open. So one subshell always waits and reports, even if
// the command signals its whole group. Both catch group signals before forking
// (so the command never inherits ignored signals), and the leader ignores them
// afterwards so reading the lease is not interrupted. A nested subshell sets
// the environment and becomes the command. A shell may exit there instead of
// exporting a readonly name. That is a status too.
const SUPERVISOR = String.raw`
IFS= read -r start || exit 1
case "$start" in start|native) ;; *) exit 1 ;; esac
trap : HUP INT QUIT ABRT PIPE ALRM TERM USR1 USR2
(
  trap : HUP INT QUIT ABRT PIPE ALRM TERM USR1 USR2
  (
    if [ "$start" = native ]; then
      exec /usr/bin/env -i WHARFIE_NATIVE_MODE=activity "$1" <&4 4<&-
    fi
    while IFS= read -r item <&4; do
      if [ -z "$item" ]; then
        # The executable is absolute. Only a deferred assignment can precede
        # it, kept in the shell's positional parameters until the last read.
        case "$1" in item=*) export "$1" || exit 125; shift ;; esac
        exec "$@" 4<&-
      fi
      case "$item" in
        item=*) set -- "$item" "$@" ;;
        *) export "$item" || exit 125 ;;
      esac
    done
    exit 125
  ) 3>&-
  printf '%d\n' "$?" >&3
) </dev/null &
trap '' HUP INT QUIT ABRT PIPE ALRM TERM USR1 USR2
IFS= read -r stop || :
kill -TERM 0
/bin/sleep 0.1
kill -KILL 0
`;

/**
 * @typedef {'invalid'|'failed'|'timeout'|'output-limit'|'interrupted'|'protocol'} HelperFailure
 * @typedef {{ok: true, stdout: string} | {ok: false, reason: HelperFailure}} HelperResult
 * @typedef {{stop: () => void, interrupt?: (kind: 'cancel'|'deadline') => void, closed: Promise<HelperResult>}} ActivityHelper
 */

/**
 * Validate again in the host. A helper is a trusted application program,
 * never an effect adapter. It gets no implicit host environment or input.
 * @param {Record<string, any>} request - Authored helper request.
 * @returns {{executable: string, args: string[], environment: string, timeoutMs: number}} - Bounded launch values.
 */
function normalizeRequest(request) {
  const { executable, args, env, timeoutMs } = request;
  if (
    !['darwin', 'linux'].includes(process.platform) ||
    Object.keys(request).some(
      (key) => !['executable', 'args', 'env', 'timeoutMs'].includes(key),
    ) ||
    typeof executable !== 'string' ||
    !isAbsolute(executable) ||
    executable.includes('\0') ||
    !Array.isArray(args) ||
    args.length > 256 ||
    Object.keys(args).length !== args.length ||
    !Array.from(args).every(
      (arg) => typeof arg === 'string' && !arg.includes('\0'),
    ) ||
    !env ||
    Object.prototype.toString.call(env) !== '[object Object]' ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 2_147_483_647
  ) {
    throw new TypeError('Invalid activity helper request.');
  }
  let environment = '';
  for (const [key, value] of Object.entries(env)) {
    if (
      !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key) ||
      typeof value !== 'string' ||
      value.includes('\0') ||
      value.includes('\n')
    ) {
      throw new TypeError('Invalid activity helper environment.');
    }
    environment += `${key}=${value}\n`;
  }
  if (
    Buffer.byteLength([executable, ...args, environment].join('\0')) >
    MAX_REQUEST_BYTES
  ) {
    throw new TypeError('Activity helper request is too large.');
  }
  return { executable, args, environment: `${environment}\n`, timeoutMs };
}

/**
 * A reaped leader alone says nothing about a grandchild still holding a lock.
 * Only ESRCH proves absence. Allow the system reaper time to collect orphans.
 * @param {number} pid - Original detached leader.
 * @param {{until?: () => number, parentPid?: number}} options - Current monotonic deadline, which a stop can bring forward, or the surviving supervisor to monitor during replacement.
 * @returns {Promise<void>}
 */
export async function confirmGroupExit(pid, { until, parentPid }) {
  const limit = performance.now() + STOP_TIMEOUT_MS;
  for (;;) {
    if (parentPid !== undefined && process.ppid !== parentPid) break;
    try {
      process.kill(-pid, 0);
    } catch (error) {
      const code = /** @type {NodeJS.ErrnoException} */ (error).code;
      if (code === 'ESRCH') return;
      // macOS may report EPERM while the last group members are exiting.
      // Like a positive probe it grants no authority, even at timeout.
      if (code !== 'EPERM') break;
    }
    if (performance.now() >= (until?.() ?? limit)) break;
    await delay(20);
  }
  throw new Error('Activity helper group exit unconfirmed.');
}

/**
 * Run one group in the attempt's private scratch. Rejection is reserved for
 * lost containment; ordinary command failures never carry arguments, paths,
 * environment, output or OS errors back across the transport.
 * @param {Record<string, any>} request - Private request from the runner.
 * @param {string} cwd - Host-owned working directory.
 * @param {(group: number) => Promise<void>} [beforeStart] - Persist group identity before granting the launch lease.
 * @param {() => boolean} [interrupted] - Recheck the attempt after an asynchronous pin or a suspended host.
 * @param {import('./native-activity-wire.js').NativeActivityWire} [wire] - Host transcript of a native activity, which replaces the request and its output.
 * @returns {ActivityHelper} - Stop control and exit barrier.
 */
export function startActivityHelper(
  request,
  cwd,
  beforeStart,
  interrupted,
  wire,
) {
  let command;
  try {
    // A native program is the activity. Like a Node handler it has no budget
    // of its own: the attempt's cancellation and deadline bound it.
    command = wire
      ? {
          executable: wire.executable,
          args: [],
          environment: '',
          timeoutMs: Infinity,
        }
      : normalizeRequest(request);
  } catch {
    return {
      stop() {},
      closed: Promise.resolve({ ok: false, reason: 'invalid' }),
    };
  }
  const expires = performance.now() + command.timeoutMs;
  const child = spawn(
    '/bin/sh',
    ['-c', SUPERVISOR, 'wharfie-helper', command.executable, ...command.args],
    {
      cwd,
      env: { PATH: '' },
      detached: true,
      stdio: ['pipe', 'pipe', 'ignore', 'pipe', 'pipe'],
    },
  );
  if (!child.stdio) {
    // Out of descriptors, Node returns a child without pipes and emits the
    // error on a later tick. Nothing was launched. Consume that event, which
    // would otherwise end the host, and report no OS detail.
    child.once('error', () => {});
    throw new Error('Activity helper launch failed.');
  }
  const [lease, stdout, , status, input] =
    /** @type {[import('node:stream').Writable, import('node:stream').Readable, null, import('node:stream').Readable, import('node:stream').Writable]} */ (
      child.stdio
    );
  /** @type {Buffer[]} */
  const chunks = [];
  let bytes = 0;
  let exitStatus = '';
  let groupAuthorized = false;
  let stopping = false;
  let closing = false;
  let prepared = Promise.resolve();
  let until = Infinity;
  /** @type {HelperFailure | undefined} */
  let failure;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let lingering;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let forceKill;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let watchdog;
  /** @type {(error: Error) => void} */
  let rejectClosed;
  const budget = wire
    ? undefined
    : setTimeout(
        () => stop('timeout'),
        Math.max(1, expires - performance.now()),
      );

  /**
   * Release the lease once. During shutdown an interruption can bring the
   * deadline forward; nothing renews it.
   * @param {HelperFailure} [reason] - First observed failure.
   */
  function stop(reason) {
    failure ??= reason;
    // A native reply isn't accepted until the whole group exits. A caller
    // can still interrupt that wait even if the program exited cleanly.
    const forced =
      reason === 'interrupted' || (wire && (failure || interrupted?.()));
    const allowance = forced ? STOP_TIMEOUT_MS : CLOSE_TIMEOUT_MS;
    const deadline = performance.now() + allowance;
    if (deadline >= until) return;
    until = deadline;
    clearTimeout(watchdog);
    // Once the leader has closed, only the group probe uses the deadline.
    if (!closing) {
      watchdog = setTimeout(() => {
        child.unref();
        for (const pipe of child.stdio) pipe?.destroy();
        rejectClosed(new Error('Activity helper group exit unconfirmed.'));
      }, allowance);
    }
    if (stopping) return;
    stopping = true;
    clearTimeout(budget);
    lease.end();
    if (wire) input.destroy();
    clearTimeout(lingering);
    // If the leader was stopped (for example by SIGSTOP) and cannot read EOF
    // on its lease, kill the still-unreaped group directly before giving up.
    forceKill = setTimeout(() => {
      if (
        !groupAuthorized ||
        !child.pid ||
        child.exitCode !== null ||
        child.signalCode !== null
      ) {
        return;
      }
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
    }, FORCE_KILL_DELAY_MS);
  }

  /**
   * A running program gets the worker's grace to answer. During shutdown
   * shorten the group deadline without discarding an otherwise clean reply.
   * @param {'cancel'|'deadline'} kind - Only cancellation needs a new frame.
   * @returns {void}
   */
  function interrupt(kind) {
    if (stopping) return stop();
    if (!wire?.launched) return stop('interrupted');
    if (kind === 'deadline') return;
    const frame = wire.cancel();
    if (frame) input.write(frame);
  }

  /** @type {Promise<HelperResult>} */
  const closed = new Promise((resolve, reject) => {
    rejectClosed = reject;
    for (const stream of [lease, stdout, status]) {
      stream.on('error', () => stop('failed'));
    }
    // A program may exit without reading a cancellation that crossed its
    // terminal. Only its transcript and status describe the outcome.
    input.on('error', () => {
      if (!wire) stop('failed');
    });
    child.on('error', () => stop('failed'));
    child.once('spawn', async () => {
      if (!child.pid) return;
      try {
        // Do not authorize group signalling until setsid has succeeded.
        process.kill(-child.pid, 0);
        groupAuthorized = true;
        if (stopping) return;
        if (beforeStart) {
          prepared = beforeStart(child.pid);
          // Without a saved identity the attempt cannot continue.
          prepared.catch(() => stop('interrupted'));
          await prepared;
          if (stopping) return;
        }
        // A callback can resume before a due timer gets an event-loop turn.
        // Never release a launch lease on the strength of an earlier check.
        if (interrupted?.()) return stop('interrupted');
        if (performance.now() >= expires) return stop('timeout');
        if (wire) input.write(wire.launch());
        else input.end(command.environment);
        lease.write(wire ? 'native\n' : 'start\n');
      } catch {
        stop('failed');
      }
    });
    stdout.on('data', (chunk) => {
      if (wire) {
        if (failure) return;
        try {
          wire.receive(chunk);
        } catch {
          return stop('protocol');
        }
        if (wire.terminal && !stopping) {
          lingering = setTimeout(() => stop('timeout'), STOP_TIMEOUT_MS);
        }
        return;
      }
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) stop('output-limit');
      else if (!failure) chunks.push(chunk);
    });
    status.on('data', (chunk) => {
      exitStatus += chunk;
      if (exitStatus.includes('\n')) stop();
    });
    child.once('exit', () => {
      if (!stopping) stop('failed');
      clearTimeout(forceKill);
    });
    child.once('close', async () => {
      clearTimeout(forceKill);
      // A concurrent stop may close the shell while a ledger fence is still
      // committing. Keep that operation inside the same shutdown watchdog.
      try {
        await prepared;
      } catch {
        closing = true;
        clearTimeout(watchdog);
        reject(new Error('Helper supervision could not be established.'));
        return;
      }
      closing = true;
      clearTimeout(budget);
      clearTimeout(watchdog);
      if (!child.pid) {
        resolve({ ok: false, reason: 'failed' });
        return;
      }
      confirmGroupExit(child.pid, { until: () => until }).then(() => {
        if (exitStatus !== '0\n') failure ??= 'failed';
        // Every holder of the pipe is gone, so no later frame can exist.
        if (wire && !stdout.readableEnded) failure ??= 'failed';
        resolve(
          failure
            ? { ok: false, reason: failure }
            : { ok: true, stdout: Buffer.concat(chunks).toString('utf8') },
        );
      }, reject);
    });
  });
  return {
    stop: () => stop('interrupted'),
    closed,
    ...(wire ? { interrupt } : {}),
  };
}
