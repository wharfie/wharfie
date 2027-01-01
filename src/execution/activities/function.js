import { getAsset } from '../../host/node-sea.js';
import { importModuleNamespace } from '../../host/module-namespace.js';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { brotliDecompressSync } from 'node:zlib';

import worker from './worker.js';
import {
  ActivityAttemptProtocolError,
  getActivityAttemptProtocolSymbol,
  runNodeActivityAttempt,
} from '../../contracts/activity-attempt.js';
import { inheritTransportDiagnostic } from '../../contracts/activity-transport-diagnostic.js';
import {
  ActivityProtocolTranscriptValidator,
  validateActivityProtocolComponentFrame,
  validateActivityProtocolHostFrame,
} from '../../contracts/activity-protocol.js';
import { assertNoActivityEnvironmentVariables } from '../../contracts/assets/activity-environment.js';
import { parseFunctionAssetDescription } from '../../contracts/assets/function-asset.js';
import { validateSha256Digest } from '../../contracts/application-revision.js';
import { cloneJsonObject } from '../../contracts/json-value.js';
import { assertLogicalId } from '../../contracts/logical-id.js';
import { normalizeExternalDependencies } from '../../contracts/assets/resolve-externals.js';

/**
 * @typedef ExternalDependencyDescription
 * @property {string} name - name.
 * @property {string} version - version.
 */

/**
 * @typedef ExternalDependencyInput
 * @property {string} name - name.
 * @property {string} version - Exact canonical semantic version.
 */

/**
 * @typedef FunctionProperties
 * @property {(string | ExternalDependencyInput)[]} [external] - external.
 */

/**
 * @typedef FunctionEntrypoint
 * @property {string} path - path.
 * @property {string} [export] - export.
 */

/**
 * @typedef FunctionOptions
 * @property {string} name - name.
 * @property {FunctionEntrypoint} entrypoint - entrypoint.
 * @property {FunctionProperties} [properties] - properties.
 */

/**
 * @typedef PreparedFunctionBundle
 * @property {string} codeString - Exact bundled activity source.
 * @property {Buffer | Uint8Array | null} [externalsTar] - Exact frozen external archive bytes.
 * @property {import('../../contracts/application-revision.js').Sha256Digest} [externalArchiveDigest] - Expected raw archive digest.
 */

/**
 * @typedef ActivityAttemptRunOptions
 * @property {AbortSignal} [signal] - Optional host cancellation signal.
 * @property {(frame: Readonly<Record<string, any>>) => unknown | Promise<unknown>} [onComponentFrame] - Optional ordered host component-frame sink. Resolution acknowledges the frame.
 * @property {(request: Readonly<Record<string, any>>, options: {signal: AbortSignal}) => unknown | Promise<unknown>} [handleEffect] - Optional trusted host managed-effect handler. Once dispatched it must eventually settle after options.signal aborts; the attempt retains its lifetime until it does.
 * @property {import('./worker.js').BootedActivityWorker} [booted] - Worker started before this attempt was recorded.
 * @property {number} [readyTimeoutMs] - Maximum time for the one-shot worker to load its private wrapper.
 * @property {number} [cancellationGraceMs] - Cooperative cancellation grace before the one-shot worker is terminated.
 */

/**
 * @typedef BootedActivityAttempt
 * @property {(startFrame: unknown, options?: ActivityAttemptRunOptions) => Promise<Readonly<import('../../contracts/activity-attempt.js').ActivityAttemptEvidence>>} run - Run the single attempt this worker was started for.
 * @property {() => Promise<void>} release - Stop the worker if it was never used.
 */

/**
 * An untrusted sandbox return value was not a valid restricted attempt
 * transcript. Its local cause stays in-process; callers only receive a stable
 * protocol-shaped diagnostic.
 */
export class ActivityAttemptEvidenceError extends ActivityAttemptProtocolError {
  /**
   * @param {string} message - Safe diagnostic message.
   * @param {Record<string, any>} [details] - Safe structured details.
   * @param {{cause?: unknown}} [options] - Local-only cause.
   */
  constructor(message, details = {}, options = {}) {
    super('activity-attempt-evidence-invalid', message, details, options);
    this.name = 'ActivityAttemptEvidenceError';
    inheritTransportDiagnostic(this, options.cause);
  }
}

/**
 * The transitional worker boundary could not produce evidence for an attempt.
 * This intentionally has no fabricated component terminal: a failed worker
 * transport does not prove what component code did or did not execute.
 */
export class ActivityAttemptTransportError extends Error {
  /**
   * @param {Readonly<Record<string, any>>} start - Accepted start frame.
   * @param {unknown} cause - Local worker/transport failure.
   */
  constructor(start, cause) {
    super('The activity attempt transport did not return verifiable evidence.');
    this.name = 'ActivityAttemptTransportError';
    this.code = 'activity-attempt-transport-failed';
    this.start = start;
    this.attemptId = start.attemptId;
    this.cause = cause;
    inheritTransportDiagnostic(this, cause);
  }
}

/**
 * @param {any} value - Value to freeze recursively.
 * @returns {any} - Same frozen value.
 */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) {
    return value;
  }
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

/**
 * Compare two already strict JSON values without relying on object insertion
 * order. Protocol evidence from a worker may legitimately have a different
 * property order after structured cloning.
 * @param {any} left - First JSON value.
 * @param {any} right - Second JSON value.
 * @returns {boolean} - Whether values are structurally identical.
 */
function hasSameJsonValue(left, right) {
  if (Object.is(left, right)) return true;
  if (
    left === null ||
    right === null ||
    typeof left !== 'object' ||
    typeof right !== 'object'
  ) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    return (
      left.length === right.length &&
      left.every((item, index) => hasSameJsonValue(item, right[index]))
    );
  }
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key, index) =>
        key === rightKeys[index] && hasSameJsonValue(left[key], right[key]),
    )
  );
}

/**
 * @param {Record<string, any>} value - Candidate object.
 * @param {string[]} keys - Exact supported keys.
 * @param {string} label - Human-readable value name.
 * @returns {void}
 */
function assertExactKeys(value, keys, label) {
  const allowed = new Set(keys);
  if (
    Object.keys(value).length !== keys.length ||
    Object.keys(value).some((key) => !allowed.has(key))
  ) {
    throw new TypeError(`${label} has unsupported or missing fields.`);
  }
}

/**
 * Validate one host-owned start before it is passed into an in-process handler
 * or the worker. This binds a bundle selection to its declared activity ID.
 * @param {string} name - Declared activity ID.
 * @param {unknown} value - Candidate start frame.
 * @returns {Readonly<Record<string, any>>} - Validated immutable start.
 */
function validateActivityAttemptStart(name, value) {
  assertLogicalId(name, 'activity name');
  let start;
  try {
    start = validateActivityProtocolHostFrame(value, 'activity attempt start');
  } catch (cause) {
    throw new ActivityAttemptProtocolError(
      'activity-start-invalid',
      'The activity host supplied an invalid attempt start frame.',
      {},
      { cause },
    );
  }
  if (start.type !== 'start') {
    throw new ActivityAttemptProtocolError(
      'activity-start-invalid',
      'The activity host must begin an attempt with a start frame.',
    );
  }
  if (start.activityId !== name) {
    throw new ActivityAttemptProtocolError(
      'activity-id-mismatch',
      'The activity attempt start does not select this activity bundle.',
      { expectedActivityId: name, receivedActivityId: start.activityId },
    );
  }
  return start;
}

/**
 * Revalidate host-collected evidence from the framed private worker transport.
 * The worker never returns an aggregate transcript: every retained frame was
 * accepted by the host before its acknowledgement. This final clone still
 * protects callers from mutable references and keeps the public evidence ABI
 * strict. Cancellation and correlated host-managed effects are replayed from
 * host-owned evidence.
 * @param {unknown} value - Candidate worker result.
 * @param {Readonly<Record<string, any>>} expectedStart - Host-accepted start.
 * @returns {Readonly<import('../../contracts/activity-attempt.js').ActivityAttemptEvidence>} - Fresh frozen evidence.
 */
function revalidateWorkerActivityAttemptEvidence(value, expectedStart) {
  try {
    const evidence = cloneJsonObject(value, 'worker activity attempt evidence');
    assertExactKeys(
      evidence,
      ['status', 'start', 'terminal', 'frames', 'transcript'],
      'worker activity attempt evidence',
    );
    if (!Array.isArray(evidence.frames) || evidence.frames.length < 2) {
      throw new TypeError(
        'worker activity attempt evidence.frames must contain a start and terminal frame.',
      );
    }
    const workerStart = validateActivityProtocolHostFrame(
      evidence.start,
      'worker activity attempt evidence.start',
    );
    if (
      workerStart.type !== 'start' ||
      !hasSameJsonValue(workerStart, expectedStart)
    ) {
      throw new TypeError(
        'worker activity attempt evidence.start does not match the host start frame.',
      );
    }

    const transcript = new ActivityProtocolTranscriptValidator();
    /** @type {Readonly<Record<string, any>>[]} */
    const frames = [];
    let terminal = /** @type {Readonly<Record<string, any>> | null} */ (null);
    for (const [index, frame] of evidence.frames.entries()) {
      if (index === 0) {
        const accepted = transcript.acceptHostFrame(frame);
        if (
          accepted.type !== 'start' ||
          !hasSameJsonValue(accepted, expectedStart)
        ) {
          throw new TypeError(
            'worker activity attempt evidence.frames[0] does not match the host start frame.',
          );
        }
        frames.push(accepted);
        continue;
      }

      if (frame?.type === 'cancel' || frame?.type === 'effect-result') {
        const accepted = transcript.acceptHostFrame(frame);
        frames.push(accepted);
        continue;
      }
      const accepted = validateActivityProtocolComponentFrame(
        frame,
        `worker activity attempt evidence.frames[${index}]`,
      );
      const isTerminal = [
        'completed',
        'failed',
        'cancelled',
        'deadline-exceeded',
        'protocol-failed',
      ].includes(accepted.type);
      if (isTerminal && index !== evidence.frames.length - 1) {
        throw new TypeError(
          'The activity terminal must be the final worker evidence frame.',
        );
      }
      const acceptedByTranscript = transcript.acceptComponentFrame(accepted);
      frames.push(acceptedByTranscript);
      if (isTerminal) terminal = acceptedByTranscript;
    }

    if (!terminal) {
      throw new TypeError(
        'worker activity attempt evidence has no terminal frame.',
      );
    }
    if (!hasSameJsonValue(evidence.terminal, terminal)) {
      throw new TypeError(
        'worker activity attempt evidence.terminal does not match its final frame.',
      );
    }
    if (evidence.status !== terminal.type) {
      throw new TypeError(
        'worker activity attempt evidence.status does not match its terminal type.',
      );
    }
    const snapshot = transcript.snapshot();
    if (!hasSameJsonValue(evidence.transcript, snapshot)) {
      throw new TypeError(
        'worker activity attempt evidence.transcript does not match its frames.',
      );
    }
    return /** @type {Readonly<import('../../contracts/activity-attempt.js').ActivityAttemptEvidence>} */ (
      deepFreeze({
        status: terminal.type,
        start: frames[0],
        terminal,
        frames,
        transcript: snapshot,
      })
    );
  } catch (cause) {
    if (cause instanceof ActivityAttemptEvidenceError) throw cause;
    throw new ActivityAttemptEvidenceError(
      'The activity worker returned invalid attempt evidence.',
      {},
      { cause },
    );
  }
}

/**
 * Validate a prepared code/archive pair without creating a worker. Packaged
 * and prepared Activity Protocol attempts share this frozen-bundle integrity
 * boundary so archive verification cannot drift.
 * @param {PreparedFunctionBundle} bundle - Exact in-memory runtime bundle.
 * @returns {{ functionCodeString: string, externalsTar: Buffer | null, externalBundleDigest: string }} - Validated prepared bytes.
 */
function validatePreparedBundle(bundle) {
  if (
    !bundle ||
    typeof bundle !== 'object' ||
    Array.isArray(bundle) ||
    typeof bundle.codeString !== 'string' ||
    bundle.codeString.length === 0
  ) {
    throw new TypeError(
      'Prepared function bundle requires a nonempty codeString.',
    );
  }
  const functionCodeString = bundle.codeString;
  const externalsTar =
    bundle.externalsTar === undefined || bundle.externalsTar === null
      ? null
      : Buffer.from(bundle.externalsTar);
  if (externalsTar && externalsTar.length === 0) {
    throw new TypeError(
      'Prepared function bundle externalsTar must not be empty when provided.',
    );
  }
  if (externalsTar) {
    const expectedArchiveDigest = validateSha256Digest(
      bundle.externalArchiveDigest,
      'prepared function bundle externalArchiveDigest',
    );
    const actualArchiveDigest = {
      algorithm: 'sha256',
      value: createHash('sha256').update(externalsTar).digest('base64url'),
    };
    if (
      actualArchiveDigest.algorithm !== expectedArchiveDigest.algorithm ||
      actualArchiveDigest.value !== expectedArchiveDigest.value
    ) {
      throw new Error(
        'Bundled external archive does not match its embedded build digest.',
      );
    }
  } else if (
    Object.prototype.hasOwnProperty.call(bundle, 'externalArchiveDigest')
  ) {
    throw new Error(
      'Prepared function bundle declares an external archive digest without archive bytes.',
    );
  }
  return {
    functionCodeString,
    externalsTar,
    externalBundleDigest: worker.getExternalBundleDigest(externalsTar),
  };
}

class Function {
  /**
   * @param {FunctionOptions} options - options.
   */
  constructor({ name, entrypoint, properties = {} }) {
    if (!name) {
      throw new Error('Function expects a name as an argument');
    }
    const untypedProperties = /** @type {Record<string, any>} */ (properties);
    if (Object.prototype.hasOwnProperty.call(untypedProperties, 'resources')) {
      throw new TypeError(
        `Activity '${name}' no longer supports properties.resources.`,
      );
    }
    assertNoActivityEnvironmentVariables(
      untypedProperties.environmentVariables,
      name,
    );
    const { external } = properties;
    const normalizedExternal = normalizeExternalDependencies(
      external,
      entrypoint?.path,
    );
    this.name = name;
    this.entrypoint = entrypoint;
    this.properties = {
      ...(normalizedExternal ? { external: normalizedExternal } : {}),
    };
  }

  /**
   * Run the private Activity Protocol v1 bundle entrypoint. It never
   * constructs an invocation context or arbitrary resource RPC.
   * The worker transport is framed: the host emits start/cancel, validates and
   * acknowledges component frames in order, and builds evidence locally.
   * @param {string} name - Declared activity ID.
   * @param {PreparedFunctionBundle} bundle - Exact in-memory runtime bundle.
   * @param {unknown} startFrame - Host-owned Activity Protocol start frame.
   * @param {ActivityAttemptRunOptions} [options] - Optional host cancellation controls.
   * @returns {Promise<Readonly<import('../../contracts/activity-attempt.js').ActivityAttemptEvidence>>} - Revalidated attempt evidence.
   */
  static async runPreparedActivityAttempt(
    name,
    bundle,
    startFrame,
    options = {},
  ) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError(
        'Activity attempt options must be an object when provided.',
      );
    }
    const start = validateActivityAttemptStart(name, startFrame);
    const { functionCodeString, externalsTar, externalBundleDigest } =
      validatePreparedBundle(bundle);
    let rawEvidence;
    try {
      rawEvidence = await worker.runActivityAttemptInSandbox(
        name,
        functionCodeString,
        start,
        {
          ...(externalsTar && externalsTar.length > 0 ? { externalsTar } : {}),
          externalBundleDigest,
          entrypointSymbol: getActivityAttemptProtocolSymbol(name),
          ...(options.handleEffect !== undefined
            ? { handleEffect: options.handleEffect }
            : {}),
          ...(options.onComponentFrame !== undefined
            ? { onComponentFrame: options.onComponentFrame }
            : {}),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
          ...(options.booted !== undefined ? { booted: options.booted } : {}),
          ...(options.readyTimeoutMs !== undefined
            ? { readyTimeoutMs: options.readyTimeoutMs }
            : {}),
          ...(options.cancellationGraceMs !== undefined
            ? { cancellationGraceMs: options.cancellationGraceMs }
            : {}),
        },
      );
    } catch (cause) {
      if (
        cause &&
        typeof cause === 'object' &&
        /** @type {{code?: unknown}} */ (cause).code ===
          'activity-attempt-evidence-invalid'
      ) {
        throw new ActivityAttemptEvidenceError(
          'The activity worker emitted invalid framed evidence.',
          {},
          { cause },
        );
      }
      throw new ActivityAttemptTransportError(start, cause);
    }

    return revalidateWorkerActivityAttemptEvidence(rawEvidence, start);
  }

  /**
   * Read and validate a packaged activity asset into the same prepared-bundle
   * shape used for source execution. The code bytes are still content-bound by
   * the function asset and its frozen external archive receipt.
   * @param {string} name - Declared activity ID.
   * @returns {Promise<PreparedFunctionBundle>} - Exact prepared bundle.
   */
  static async readPackagedBundle(name) {
    const functionAssetBuffer = await getAsset(name);
    const functionDescriptionBuffer = Buffer.from(functionAssetBuffer);
    const {
      description: assetDescription,
      codeBundleBytes,
      externalArchiveBytes,
    } = parseFunctionAssetDescription(
      functionDescriptionBuffer,
      `Packaged activity '${name}' function asset`,
    );
    const functionBuffer = brotliDecompressSync(codeBundleBytes);
    if (assetDescription.activity !== name) {
      throw new Error(
        `Packaged activity '${name}' does not match function asset activity '${assetDescription.activity}'.`,
      );
    }
    const target = assetDescription.target;
    if (
      target.nodeVersion !== process.versions.node ||
      target.platform !== process.platform ||
      target.architecture !== process.arch
    ) {
      throw new Error(
        `Packaged activity '${name}' function asset target does not match the running executable.`,
      );
    }
    const runtimeReport = /** @type {any} */ (process.report?.getReport?.());
    if (
      target.platform === 'linux' &&
      !runtimeReport?.header?.glibcVersionRuntime
    ) {
      throw new Error(
        `Packaged activity '${name}' requires a positively identified glibc runtime.`,
      );
    }
    const externalsTar =
      externalArchiveBytes.length > 0 ? externalArchiveBytes : null;
    const externalDependencyReceipt =
      assetDescription.externalDependencyReceipt;
    return {
      codeString: functionBuffer.toString(),
      ...(externalsTar ? { externalsTar } : {}),
      ...(externalDependencyReceipt
        ? { externalArchiveDigest: externalDependencyReceipt.archiveDigest }
        : {}),
    };
  }

  /**
   * Run one packaged activity through the private Activity Protocol wrapper.
   * This returns physical attempt evidence instead of an application value.
   * @param {string} name - Declared activity ID.
   * @param {unknown} startFrame - Host-owned Activity Protocol start frame.
   * @param {ActivityAttemptRunOptions} [options] - Optional host cancellation controls.
   * @returns {Promise<Readonly<import('../../contracts/activity-attempt.js').ActivityAttemptEvidence>>} - Revalidated attempt evidence.
   */
  static async runActivityAttempt(name, startFrame, options = {}) {
    const bundle = await Function.readPackagedBundle(name);
    return await Function.runPreparedActivityAttempt(
      name,
      bundle,
      startFrame,
      options,
    );
  }

  /**
   * Start the worker for one packaged attempt without giving it the activity
   * bundle. The caller can then record the attempt, or safely try again after
   * an `ActivityWorkerStartError`. Always release the result.
   * @param {string} name - Declared activity ID.
   * @param {{signal?: AbortSignal, bootTimeoutMs?: number}} [options] - Host stop and startup allowance.
   * @returns {Promise<BootedActivityAttempt>} - Worker for exactly one attempt.
   */
  static async bootActivityAttempt(name, options = {}) {
    const bundle = await Function.readPackagedBundle(name);
    const { functionCodeString, externalsTar, externalBundleDigest } =
      validatePreparedBundle(bundle);
    const booted = await worker.bootActivityWorker(name, functionCodeString, {
      ...(externalsTar && externalsTar.length > 0 ? { externalsTar } : {}),
      externalBundleDigest,
      ...options,
    });
    return Object.freeze({
      run: (
        /** @type {unknown} */ startFrame,
        /** @type {ActivityAttemptRunOptions} */ runOptions = {},
      ) =>
        Function.runPreparedActivityAttempt(name, bundle, startFrame, {
          ...runOptions,
          booted,
        }),
      release: booted.release,
    });
  }

  /**
   * Resolve the selected source export for the protocol attempt path.
   * @returns {Promise<{handler: (input: any, runtime: any) => any}>} - Selected handler.
   */
  async _loadEntrypoint() {
    const entryPath = path.isAbsolute(this.entrypoint.path)
      ? this.entrypoint.path
      : path.resolve(this.entrypoint.path);

    // CJS: require() exists. ESM: import via a static-import wrapper so an
    // exported `then` is never treated as a promise resolver.
    const handler =
      typeof require === 'function'
        ? // eslint-disable-next-line import/no-dynamic-require, no-undef
          require(entryPath)
        : (await importModuleNamespace(pathToFileURL(entryPath))).namespace;

    const candidate = this.entrypoint.export
      ? handler?.[this.entrypoint.export]
      : // for ESM default exports
        (handler?.default ?? handler);

    if (typeof candidate !== 'function') {
      throw new TypeError(
        `Invalid function entrypoint: ${this.entrypoint.path} export ${
          this.entrypoint.export || 'default'
        } is not a function`,
      );
    }
    // A callable default export can itself have a `then` property.
    return { handler: candidate };
  }

  /**
   * Run a source activity through the Node Activity Protocol v1 adapter.
   * Source activities with external packages must still use the sealed bundle
   * path; this in-process path intentionally constructs no resource context.
   * @param {unknown} startFrame - Host-owned Activity Protocol start frame.
   * @param {ActivityAttemptRunOptions} [options] - Optional host cancellation controls.
   * @returns {Promise<Readonly<import('../../contracts/activity-attempt.js').ActivityAttemptEvidence>>} - Physical attempt evidence.
   */
  async runActivityAttempt(startFrame, options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError(
        'Activity attempt options must be an object when provided.',
      );
    }
    if (
      Array.isArray(this.properties.external) &&
      this.properties.external.length > 0
    ) {
      throw new Error(
        `Source activity '${this.name}' declares external packages and must run through a prepared application revision.`,
      );
    }
    const start = validateActivityAttemptStart(this.name, startFrame);
    const { handler } = await this._loadEntrypoint();
    return await runNodeActivityAttempt({
      startFrame: start,
      handler,
      ...(options.handleEffect === undefined
        ? {}
        : { handleEffect: options.handleEffect }),
      ...(options.onComponentFrame === undefined
        ? {}
        : { onComponentFrame: options.onComponentFrame }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  }
}

export default Function;
