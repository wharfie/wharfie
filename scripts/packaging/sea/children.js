import { lstatSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createPackageSeaCoordinatorHandoff } from '../../package-sea-coordinator-handoff.js';
import { recordCommandFailure } from '../../validation-failure.js';

const RESIDENT_SERVICE_TIMEOUT_MS = 20_000;

const RESIDENT_SERVICE_POLL_INTERVAL_MS = 50;

export const CRASH_RECOVERY_TIMEOUT_MS = 60_000;

export const CRASH_RECOVERY_POLL_INTERVAL_MS = 100;

export const seaCoordinatorHandoff = createPackageSeaCoordinatorHandoff();

/** @typedef {{code: number | null, signal: string | null}} ResidentServiceExit */

/**
 * @param {number} milliseconds - Delay duration.
 * @returns {Promise<void>} - Resolves after the requested duration.
 */
export function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Spawn a resident SEA while retaining bounded diagnostics for a failed
 * lifecycle assertion. This is deliberately asynchronous: ledger-service
 * does not terminate until it receives a signal.
 * @param {string} command - Copied SEA executable path.
 * @param {{cwd: string, env: Record<string, string>, args?: string[], consumeStdout?: boolean}} options - Child process options.
 * @returns {{child: import('node:child_process').ChildProcess, exited: Promise<ResidentServiceExit>, getExit: () => ResidentServiceExit | null, getOutput: () => {stdout: string, stderr: string}}} - Resident process handle.
 */
export function spawnResidentService(command, options) {
  const child = spawn(command, options.args || [], {
    cwd: options.cwd,
    env: options.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  /** @type {ResidentServiceExit | null} */
  let exitResult = null;
  if (options.consumeStdout === false) {
    // Leaving the pipe paused creates an external response-delivery boundary:
    // the child can commit durable work, but an oversized response cannot
    // drain before the verifier sends SIGKILL.
    child.stdout?.pause();
  } else {
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      stdout = `${stdout}${String(chunk)}`.slice(-64 * 1024);
    });
  }
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk) => {
    stderr = `${stderr}${String(chunk)}`.slice(-64 * 1024);
  });
  const exited = new Promise((resolve) => {
    child.once('error', (error) => {
      stderr = `${stderr}${error instanceof Error ? error.message : String(error)}`;
      exitResult = { code: null, signal: null };
      resolve(exitResult);
    });
    child.once('exit', (code, signal) => {
      exitResult = { code, signal: signal || null };
      resolve(exitResult);
    });
  });
  return {
    child,
    exited,
    getExit: () => exitResult,
    getOutput: () => ({ stdout, stderr }),
  };
}

/**
 * @param {{getOutput: () => {stdout: string, stderr: string}, getExit?: () => ResidentServiceExit | null}} service - Resident process handle.
 * @param {string} message - Failure context.
 * @returns {Error} - Diagnostic-rich failure.
 */
export function residentServiceError(service, message) {
  const output = service.getOutput();
  const error = new Error(
    [
      message,
      output.stdout ? `stdout:\n${output.stdout}` : '',
      output.stderr ? `stderr:\n${output.stderr}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  );
  const exit = service.getExit?.();
  return recordCommandFailure(error, 'packaged-app', {
    status: exit?.code ?? null,
    signal: exit?.signal ?? null,
  });
}

/**
 * @param {Promise<T>} promise - Operation to bound.
 * @param {number} timeoutMs - Maximum wait duration.
 * @param {string} label - Failure label.
 * @returns {Promise<T>} - Completed result.
 * @template T
 */
export async function waitWithTimeout(promise, timeoutMs, label) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${timeoutMs}ms.`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * @param {{child: import('node:child_process').ChildProcess, exited: Promise<ResidentServiceExit>, getExit: () => ResidentServiceExit | null, getOutput: () => {stdout: string, stderr: string}}} service - Resident process handle.
 * @param {'SIGKILL'|'SIGTERM'} signal - Signal to send.
 * @returns {Promise<ResidentServiceExit>} - Process exit result.
 */
export async function signalResidentService(service, signal) {
  if (!service.getExit()) {
    const delivered = service.child.kill(signal);
    if (!delivered && !service.getExit()) {
      throw residentServiceError(
        service,
        `Could not send ${signal} to the resident SEA process.`,
      );
    }
  }
  return await waitWithTimeout(
    service.exited,
    RESIDENT_SERVICE_TIMEOUT_MS,
    `resident SEA process after ${signal}`,
  );
}

/**
 * Start reading a deliberately paused stdout only far enough to prove the
 * packaged response has begun. One byte is consumed; the stream is then left
 * paused so the oversized remainder continues to backpressure the child.
 * @param {{child: import('node:child_process').ChildProcess, getExit: () => ResidentServiceExit | null, getOutput: () => {stdout: string, stderr: string}}} service - Output-blocked relocated SEA.
 * @returns {Promise<Buffer>} - The first response byte.
 */
export async function waitForPausedStdoutByte(service) {
  const stdout = service.child.stdout;
  if (!stdout) {
    throw residentServiceError(
      service,
      'Output-blocked relocated SEA has no readable stdout pipe.',
    );
  }
  return await new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      stdout.removeListener('readable', readFirstByte);
      stdout.removeListener('error', rejectFromStream);
      service.child.removeListener('exit', rejectFromExit);
      stdout.pause();
    };
    const rejectWith = (/** @type {unknown} */ error) => {
      cleanup();
      reject(error);
    };
    const rejectFromStream = (/** @type {unknown} */ error) => {
      rejectWith(
        residentServiceError(
          service,
          `Could not read the relocated SEA response boundary: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    };
    const rejectFromExit = () => {
      rejectWith(
        residentServiceError(
          service,
          `Relocated SEA exited before the response boundary was observed. Exit: ${JSON.stringify(service.getExit())}.`,
        ),
      );
    };
    const readFirstByte = () => {
      const byte = stdout.read(1);
      if (byte !== null) {
        cleanup();
        resolve(Buffer.from(byte));
        return;
      }
      stdout.once('readable', readFirstByte);
    };
    const timer = setTimeout(
      () =>
        rejectWith(
          residentServiceError(
            service,
            `Relocated SEA emitted no response byte within ${CRASH_RECOVERY_TIMEOUT_MS}ms after its durable commit.`,
          ),
        ),
      CRASH_RECOVERY_TIMEOUT_MS,
    );
    stdout.once('error', rejectFromStream);
    service.child.once('exit', rejectFromExit);
    readFirstByte();
  });
}

/**
 * Force cleanup without replacing the primary verifier error.
 * @param {{child: import('node:child_process').ChildProcess, exited: Promise<ResidentServiceExit>, getExit: () => ResidentServiceExit | null} | undefined} service - Optional resident process handle.
 * @returns {Promise<void>} - Best-effort cleanup completion.
 */
export async function stopResidentServiceForCleanup(service) {
  if (!service) return;
  try {
    if (!service.getExit()) {
      service.child.kill('SIGKILL');
      await waitWithTimeout(
        service.exited,
        RESIDENT_SERVICE_TIMEOUT_MS,
        'resident SEA cleanup',
      );
    }
  } catch {
    // The outer verifier error remains the useful failure. CI worker teardown
    // will reap a pathological child that ignored SIGKILL.
  } finally {
    service.child.stdout?.destroy();
    service.child.stderr?.destroy();
  }
}

/**
 * @param {{read: () => Promise<Record<string, any> | null>}} observer - Durable lifecycle observer.
 * @param {(snapshot: Record<string, any> | null) => boolean} predicate - Required durable state.
 * @param {string} label - State being awaited.
 * @returns {Promise<Record<string, any> | null>} - Snapshot accepted by the predicate.
 */
export async function waitForDurableLifecycle(observer, predicate, label) {
  const deadline = Date.now() + RESIDENT_SERVICE_TIMEOUT_MS;
  /** @type {unknown} */
  let lastError;
  /** @type {Record<string, any> | null} */
  let lastSnapshot = null;
  while (Date.now() < deadline) {
    try {
      const snapshot = await observer.read();
      lastSnapshot = snapshot;
      if (predicate(snapshot)) return snapshot;
    } catch (error) {
      lastError = error;
    }
    await delay(RESIDENT_SERVICE_POLL_INTERVAL_MS);
  }
  const errorDetail = lastError instanceof Error ? ` ${lastError.message}` : '';
  const stateDetail = lastSnapshot
    ? ` Last lifecycle snapshot: ${JSON.stringify(lastSnapshot)}.`
    : '';
  throw new Error(
    `Durable ledger-service lifecycle did not reach ${label}.${stateDetail}${errorDetail}`,
  );
}

/**
 * Wait for one durable run transition while failing immediately if the
 * output-blocked relocated SEA exits. Diagnostics summarize the large run
 * instead of copying its response-padding history into an error.
 * @param {{read: () => Promise<Record<string, any> | null>}} observer - Exact-run reader.
 * @param {(snapshot: Record<string, any> | null) => boolean} predicate - Required durable state.
 * @param {{getExit: () => ResidentServiceExit | null, getOutput: () => {stdout: string, stderr: string}}} service - Relocated SEA child.
 * @param {string} label - State being awaited.
 * @param {number} [timeoutMs] - Settlement allowance.
 * @returns {Promise<Record<string, any> | null>} - Run accepted by the predicate.
 */
export async function waitForDurableRun(
  observer,
  predicate,
  service,
  label,
  timeoutMs = CRASH_RECOVERY_TIMEOUT_MS,
) {
  const deadline = Date.now() + timeoutMs;
  /** @type {unknown} */
  let lastError;
  /** @type {Record<string, any> | null} */
  let lastSummary = null;
  while (Date.now() < deadline) {
    if (service.getExit()) {
      throw residentServiceError(
        service,
        `Relocated SEA exited before durable run reached ${label}. Exit: ${JSON.stringify(service.getExit())}.`,
      );
    }
    try {
      const snapshot = await observer.read();
      lastSummary = snapshot
        ? {
            runStatus: snapshot.run?.status,
            invocationStatus: snapshot.invocations?.[0]?.status,
            attemptStatus: snapshot.attempts?.[0]?.status,
            effectCount: snapshot.effects?.length,
            eventCount: snapshot.events?.length,
            lastEventType: snapshot.events?.at(-1)?.type,
          }
        : null;
      if (predicate(snapshot)) return snapshot;
    } catch (error) {
      lastError = error;
    }
    await delay(CRASH_RECOVERY_POLL_INTERVAL_MS);
  }
  const errorDetail = lastError instanceof Error ? ` ${lastError.message}` : '';
  const stateDetail = lastSummary
    ? ` Last run summary: ${JSON.stringify(lastSummary)}.`
    : '';
  throw residentServiceError(
    service,
    `Durable run did not reach ${label}.${stateDetail}${errorDetail}`,
  );
}

/**
 * @param {{read: () => Promise<Record<string, any> | null>, assertReady: (snapshot: Record<string, any> | null) => Promise<Readonly<Record<string, any>>>}} observer - Durable lifecycle and readiness observer.
 * @param {(snapshot: Record<string, any> | null) => boolean} predicate - Required durable state.
 * @param {{getExit: () => ResidentServiceExit | null, getOutput: () => {stdout: string, stderr: string}}} service - Resident child to diagnose.
 * @param {string} label - State being awaited.
 * @returns {Promise<Record<string, any> | null>} - Snapshot accepted by the predicate.
 */
export async function waitForResidentLifecycle(
  observer,
  predicate,
  service,
  label,
) {
  const deadline = Date.now() + RESIDENT_SERVICE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (service.getExit()) {
      throw residentServiceError(
        service,
        `Resident SEA exited before reaching ${label}.`,
      );
    }
    let snapshot = null;
    try {
      snapshot = await observer.read();
    } catch {
      // A just-created LMDB control volume may not be observable yet.
    }
    if (predicate(snapshot)) {
      if (snapshot?.status === 'READY') {
        // A READY mismatch is a proof failure, not a transient startup read
        // to swallow and retry until the missing adoption is repaired.
        await observer.assertReady(snapshot);
      }
      return snapshot;
    }
    await delay(RESIDENT_SERVICE_POLL_INTERVAL_MS);
  }
  throw residentServiceError(service, `Resident SEA did not reach ${label}.`);
}

/**
 * Wait until the copied SEA, rather than the host observer, has created a
 * stable LMDB data/lock pair. LMDB read-only environments still register a
 * reader in an existing lock file, so observing only after both files exist
 * prevents this host process from creating or initializing control state.
 * @param {string} controlPath - Durable control-store parent selected for the resident SEA.
 * @param {{getExit: () => ResidentServiceExit | null, getOutput: () => {stdout: string, stderr: string}}} service - Resident child to diagnose.
 * @returns {Promise<void>} - Resolves after the SEA owns an initialized LMDB volume.
 */
export async function waitForResidentControlVolume(controlPath, service) {
  const dataPath = path.join(controlPath, 'lmdb', 'data.mdb');
  const lockPath = path.join(controlPath, 'lmdb', 'lock.mdb');
  const deadline = Date.now() + RESIDENT_SERVICE_TIMEOUT_MS;
  /** @type {string | null} */
  let priorSnapshot = null;
  while (Date.now() < deadline) {
    if (service.getExit()) {
      throw residentServiceError(
        service,
        'Resident SEA exited before creating its durable LMDB control volume.',
      );
    }
    const snapshotParts = [dataPath, lockPath].map((filePath) => {
      try {
        const stats = lstatSync(filePath);
        if (stats.isSymbolicLink() || !stats.isFile() || stats.size === 0) {
          return null;
        }
        return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}`;
      } catch {
        return null;
      }
    });
    if (snapshotParts.every(Boolean)) {
      const snapshot = snapshotParts.join('|');
      if (snapshot === priorSnapshot) return;
      priorSnapshot = snapshot;
    } else {
      priorSnapshot = null;
    }
    await delay(RESIDENT_SERVICE_POLL_INTERVAL_MS);
  }
  throw residentServiceError(
    service,
    'Resident SEA did not create its durable LMDB control volume.',
  );
}
