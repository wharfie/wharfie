import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const DEFAULT_DIRECTORY = fileURLToPath(
  new URL('../.wharfie/validation-failures/', import.meta.url),
);
const MAX_REPORTS = 10;
const MAX_BYTES = 2048;
const FORMAT = 'wharfie-validation-failure-v1';
const COMMANDS = new Set([
  'jest',
  'npm',
  'node',
  'wharfie',
  'packaged-app',
  'package-sea',
]);

/**
 * @typedef {object} CommandFailure
 * @property {string} command - Safe executable identifier, never its arguments.
 * @property {number | null} status - Child exit status.
 * @property {string | null} signal - Terminating signal.
 * @property {string} [sample] - File name of a sample taken of the stuck process before a timeout killed it.
 */

/** @type {WeakMap<object, CommandFailure>} */
const commandFailures = new WeakMap();

/**
 * Create one directory component without traversing a symlink at that component.
 * @param {string} directory - Directory whose parent already exists.
 * @returns {void} - Throws for a non-directory or symlink destination.
 */
function ensureRealDirectory(directory) {
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST')
      throw error;
  }
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Report destination must be a real directory.');
  }
}

/**
 * Preserve child metadata without changing the original error or retaining
 * its command arguments, environment, output, or stack in a report.
 * @param {Error} error - Original command failure.
 * @param {string} executable - Executable path.
 * @param {{status?: number | null, signal?: string | null}} result - Child result.
 * @param {{sample?: string}} [extra] - File name of a sample taken before a timeout kill.
 * @returns {Error} - The original error.
 */
export function recordCommandFailure(error, executable, result, extra = {}) {
  const name = path.basename(executable).replace(/\.(cmd|exe)$/, '');
  commandFailures.set(error, {
    command: COMMANDS.has(name) ? name : 'packaged-app',
    status: result.status ?? null,
    signal: result.signal ?? null,
    ...(extra.sample ? { sample: extra.sample } : {}),
  });
  return error;
}

const SAMPLE_NAME = /^command-sample-[0-9a-f-]{36}\.txt$/;
const MAX_SAMPLES = 10;
/** How long before a bounded command's deadline its children are sampled. */
const SAMPLE_LEAD_MS = 6_000;
// On a loaded Mac, sample can still be writing the stack at the deadline.
const SAMPLE_FINISH_WAIT_MS = 5_000;
const SAMPLE_START_WAIT_MS = 1_000;
// spawnSync only returns the command PID after it exits. Exclude pre-existing
// children, stage by PID and keep only the actual command's file. Never ask ps
// for argv, even for descendants of the command.
const SAMPLER_SCRIPT = `
umask 077
parent=$1; delay=$2; staging=$3; existing=$4
sleep "$delay"
for pid in $(pgrep -P "$parent"); do
  [ "$pid" = "$$" ] && continue
  case " $existing " in *" $pid "*) continue ;; esac
  {
    echo "sampled $(date -u +%Y-%m-%dT%H:%M:%SZ), $delay s into a bounded command"
    echo "=== pid $pid"
    ps -o pid=,ppid=,stat=,etime=,wchan= -p "$pid"
    for child in $(pgrep -P "$pid"); do ps -o pid=,ppid=,stat=,etime= -p "$child"; done
    if [ -x /usr/bin/sample ]; then
      /usr/bin/sample "$pid" 2 -file "$staging/$pid.stack" > /dev/null 2>&1
    else
      for task in /proc/$pid/task/*; do
        [ -d "$task" ] || continue
        echo "-- task \${task##*/} state=$(awk '/^State:/ {print $2}' "$task/status" 2>/dev/null) wchan=$(cat "$task/wchan" 2>/dev/null)"
        cat "$task/stack" 2>/dev/null
      done
    fi
  } > "$staging/$pid" 2>/dev/null
  : > "$staging/$pid.done"
done
`;

// Only fixed labels can accompany addresses. A thread name can contain
// arbitrary argv, including newlines that look like additional frames.
const MAC_STACK_LABELS = new Set([
  'uv_run',
  'uv__io_poll',
  'uv_sem_wait',
  'kevent',
  'kevent64',
  'poll',
  'select',
  'read',
  'write',
  '_pthread_cond_wait',
  '__psynch_cvwait',
  '__psynch_mutexwait',
  '__ulock_wait',
  '__ulock_wait2',
  'semaphore_wait_trap',
  'mach_msg2_trap',
]);
// sample merges call sites into one frame and can end their list with "...".
const MAC_FRAME_ADDRESSES =
  / \[(0x[0-9a-fA-F]{1,16}(?:,0x[0-9a-fA-F]{1,16})*(?:,\.\.\.)?)\]$/;
/** Keeps each retained frame short however many addresses sample merged. */
const MAX_FRAME_ADDRESSES = 16;

/**
 * Project the private macOS sample into numeric threads and stack frames.
 * Never copy raw headers, paths, queue/thread names or unknown symbol text.
 * @param {string} file - Staged process state, beside the raw stack.
 * @param {number} pid - Timed-out command.
 * @returns {void} - Unavailable stack data leaves process state intact.
 */
function appendMacStack(file, pid) {
  try {
    const bytes = Buffer.alloc(512 * 1024);
    const fd = openSync(
      `${file}.stack`,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    let size;
    try {
      size = readSync(fd, bytes);
    } finally {
      closeSync(fd);
    }
    const lines = bytes.toString('utf8', 0, size).split('\n', 800);
    const start = lines.indexOf('Call graph:');
    if (start < 0) return;
    const stack = [];
    for (const line of lines.slice(start + 1)) {
      if (/^(Total number|Sort by|Binary Images:)/.test(line)) break;
      const thread = /^ +\d+ Thread_\d+/.exec(line);
      if (thread) {
        stack.push(thread[0]);
        continue;
      }
      const frame = /^([ +!:|]{1,512}\d+) +(\S+)/.exec(line);
      const list = MAC_FRAME_ADDRESSES.exec(line);
      if (!stack.length || !frame || !list) continue;
      let addresses = list[1].split(',');
      // Keep the existing wait labels for single sites only. Merged frames
      // carry just the count and validated addresses.
      const label =
        addresses.length === 1 && MAC_STACK_LABELS.has(frame[2])
          ? `${frame[2]} `
          : '';
      if (addresses.length > MAX_FRAME_ADDRESSES)
        addresses = [...addresses.slice(0, MAX_FRAME_ADDRESSES), '...'];
      stack.push(`${frame[1]} ${label}[${addresses.join(',')}]`);
    }
    if (stack.length)
      appendFileSync(file, `=== sample of pid ${pid}\n${stack.join('\n')}\n`);
  } catch {
    // Keep the process state even if the stack writer failed or was late.
  }
}

/**
 * Sample a bounded command shortly before its deadline. Settle synchronously
 * on every exit path, passing the command PID only on timeout.
 * @param {number} timeoutMs - The command's deadline.
 * @param {{directory?: string, stagingParent?: string}} [options] - Sample destination and optional private scratch root.
 * @returns {{settle: (timedOutPid?: number) => string | undefined} | undefined} - Sampler, or undefined when the deadline is too short or sampling is unavailable.
 */
export function startTimeoutSampler(timeoutMs, options = {}) {
  if (
    process.platform === 'win32' ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 2 * SAMPLE_LEAD_MS
  ) {
    return undefined;
  }
  /** @type {string | undefined} */
  let staging;
  /** @type {number | undefined} */
  let group;
  const cleanup = () => {
    // Never signal this numeric group again once its PID can be reused.
    const pid = group;
    group = undefined;
    try {
      if (pid && pid > 1) process.kill(-pid, 'SIGKILL');
    } catch {}
    try {
      if (staging) rmSync(staging, { recursive: true, force: true });
    } catch {}
    staging = undefined;
  };
  try {
    const env = { PATH: '/usr/bin:/bin', LC_ALL: 'C' };
    const parent = String(process.pid);
    const existing = spawnSync('/usr/bin/pgrep', ['-P', parent], {
      env,
      encoding: 'utf8',
      timeout: 500,
      killSignal: 'SIGKILL',
    });
    // pgrep returns 1 for an empty list.
    if (existing.status !== 0 && existing.status !== 1) return undefined;
    const directory =
      options.directory ?? path.join(DEFAULT_DIRECTORY, 'samples');
    // Staged privately; only a timeout moves it into the reports directory.
    staging = mkdtempSync(
      path.join(options.stagingParent ?? tmpdir(), 'wharfie-command-sample-'),
    );
    const name = `command-sample-${randomUUID()}.txt`;
    const sampler = spawn(
      '/bin/sh',
      [
        '-c',
        SAMPLER_SCRIPT,
        'wharfie-timeout-sampler',
        parent,
        String((timeoutMs - SAMPLE_LEAD_MS) / 1000),
        staging,
        existing.stdout.trim().split(/\s+/).join(' '),
      ],
      { detached: true, stdio: 'ignore', env },
    );
    sampler.on('error', () => {});
    group = sampler.pid;
    if (!group) {
      cleanup();
      return undefined;
    }
    sampler.unref();
    return {
      settle: (timedOutPid) => {
        // A diagnostic never replaces the command's own failure.
        try {
          if (
            !timedOutPid ||
            !Number.isSafeInteger(timedOutPid) ||
            timedOutPid < 1 ||
            !group ||
            !staging
          )
            return undefined;
          // Node can't reap the async sampler during spawnSync, so kill -0
          // would still see a zombie. Wait only for this command's marker,
          // keeping partial evidence if the writer exceeds its grace period.
          const file = path.join(staging, String(timedOutPid));
          const started = performance.now();
          const pause = new Int32Array(new SharedArrayBuffer(4));
          while (!existsSync(`${file}.done`)) {
            const limit = existsSync(file)
              ? SAMPLE_FINISH_WAIT_MS
              : SAMPLE_START_WAIT_MS;
            if (performance.now() - started >= limit) break;
            Atomics.wait(pause, 0, 0, 25);
          }
          const stat = lstatSync(file);
          if (!stat.isFile() || !stat.size) return undefined;
          if (existsSync(`${file}.stack`)) appendMacStack(file, timedOutPid);
          ensureRealDirectory(path.dirname(path.dirname(directory)));
          ensureRealDirectory(path.dirname(directory));
          ensureRealDirectory(directory);
          copyFileSync(
            file,
            path.join(directory, name),
            constants.COPYFILE_EXCL,
          );
          const samples = readdirSync(directory)
            .filter((entry) => SAMPLE_NAME.test(entry))
            .map((entry) => ({
              entry,
              modified: lstatSync(path.join(directory, entry)).mtimeMs,
            }))
            .sort((left, right) => left.modified - right.modified);
          for (const old of samples.slice(
            0,
            Math.max(0, samples.length - MAX_SAMPLES),
          )) {
            unlinkSync(path.join(directory, old.entry));
          }
          return name;
        } catch {
          return undefined;
        } finally {
          cleanup();
        }
      },
    };
  } catch {
    cleanup();
    return undefined;
  }
}

/**
 * @param {unknown} error - Possible command failure.
 * @returns {CommandFailure | undefined} - Metadata recorded by the command runner.
 */
export function getCommandFailure(error) {
  // Follow Error wrappers without calling getters or looping on cyclic causes.
  for (let depth = 0; depth < 16; depth++) {
    if (typeof error !== 'object' || error === null) return undefined;
    const failure = commandFailures.get(error);
    if (failure) return failure;
    try {
      error = Object.getOwnPropertyDescriptor(error, 'cause')?.value;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * @typedef {object} FailureDiagnostic
 * @property {'jest' | 'package-sea'} runner - Validation entry point.
 * @property {string} phase - Fixed internal phase label.
 * @property {string} command - Fixed executable or validation command identifier.
 * @property {number} durationMs - Total elapsed time.
 * @property {number | null} [status] - Child exit status, if known.
 * @property {string | null} [signal] - Child terminating signal, if known.
 * @property {string} [sample] - File name of a timeout sample in samples/.
 */

/**
 * Retain only small reports produced by this helper. Unknown files,
 * directories, symlinks, and hard links are left untouched. Validation's
 * primary result always survives diagnostic I/O failures.
 * @param {FailureDiagnostic} input - Safe failure metadata.
 * @param {{directory?: string, log?: (message: string) => unknown}} [options] - Report destination and output seam.
 * @returns {string | undefined} - Retained report path, when successful.
 */
export function retainFailureDiagnostic(input, options = {}) {
  const directory = options.directory ?? DEFAULT_DIRECTORY;
  const log =
    options.log ?? ((message) => writeSync(process.stderr.fd, message));
  /** @type {string | undefined} */
  let ownedGuard;
  try {
    if (!['jest', 'package-sea'].includes(input.runner)) {
      throw new TypeError('Unknown validation runner.');
    }
    const report = {
      format: FORMAT,
      runner: input.runner,
      recordedAt: new Date().toISOString(),
      phase: /^[a-z][a-z0-9-]{0,63}$/.test(input.phase)
        ? input.phase
        : 'unknown',
      command: COMMANDS.has(input.command) ? input.command : 'unknown',
      durationMs: Number.isFinite(input.durationMs)
        ? Math.max(
            0,
            Math.min(Number.MAX_SAFE_INTEGER, Math.round(input.durationMs)),
          )
        : null,
      status:
        Number.isSafeInteger(input.status) && Math.abs(input.status ?? 0) <= 255
          ? input.status
          : null,
      signal:
        typeof input.signal === 'string' &&
        /^SIG[A-Z0-9]{1,12}$/.test(input.signal)
          ? input.signal
          : null,
      ...(typeof input.sample === 'string' && SAMPLE_NAME.test(input.sample)
        ? { sample: `samples/${input.sample}` }
        : {}),
    };
    const bytes = `${JSON.stringify(report, null, 2)}\n`;
    if (Buffer.byteLength(bytes) > MAX_BYTES)
      throw new Error('Report too large.');
    // The checkout is the trusted base. Check .wharfie before creating or
    // pruning anything beneath it; recursive mkdir would follow its symlink.
    ensureRealDirectory(path.dirname(directory));
    ensureRealDirectory(directory);
    const guard = path.join(directory, `.${input.runner}-report.lock`);
    mkdirSync(guard, { mode: 0o700 });
    ownedGuard = guard;
    const prefix = `${input.runner}-`;
    const reports = readdirSync(directory)
      .flatMap((name) => {
        if (
          !name.startsWith(prefix) ||
          !/^(jest|package-sea)-[0-9a-f-]{36}\.json$/.test(name)
        )
          return [];
        const file = path.join(directory, name);
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES)
          return [];
        try {
          const previous = JSON.parse(readFileSync(file, 'utf8'));
          return previous.format === FORMAT && previous.runner === input.runner
            ? [{ file, modified: stat.mtimeMs }]
            : [];
        } catch {
          return [];
        }
      })
      .sort((left, right) => left.modified - right.modified);
    // Prune before writing, so a failed removal never increases retained count.
    for (const report of reports.slice(
      0,
      Math.max(0, reports.length - MAX_REPORTS + 1),
    )) {
      unlinkSync(report.file);
    }
    const destination = path.join(directory, `${prefix}${randomUUID()}.json`);
    writeFileSync(destination, bytes, { flag: 'wx', mode: 0o600 });
    // A closed stderr must not turn a successfully retained diagnostic into a
    // failed validation or hide its original exit status/signal.
    try {
      log(`Validation failure report: ${destination}\n`);
    } catch {}
    return destination;
  } catch {
    try {
      log(
        'Could not retain validation failure report; original failure is unchanged.\n',
      );
    } catch {}
    return undefined;
  } finally {
    if (ownedGuard) {
      try {
        rmdirSync(ownedGuard);
      } catch {
        // Never recursively remove a guard or replace the validation failure.
      }
    }
  }
}
