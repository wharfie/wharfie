import { randomBytes, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { isIP } from 'node:net';
import { connect, createServer } from 'node:tls';

import {
  assertExactKeys,
  hasSameCanonicalJson,
} from '../../ledger/records/execution-ledger-contract.js';
import { serializeActivityAttemptError } from '../../contracts/activity-attempt.js';
import {
  ACTIVITY_PROTOCOL_MAX_ENCODED_FRAME_BYTES,
  ACTIVITY_PROTOCOL_NAME,
  ACTIVITY_PROTOCOL_VERSION,
  validateActivityProtocolHostFrame,
  validateActivityProtocolComponentFrame,
} from '../../contracts/activity-protocol.js';
import { ResidentWorkerDrainExpired } from '../../contracts/activity-transport-diagnostic.js';
import {
  getManifestActivityNames,
  invokeManifestActivityAttemptWithStart,
  resolveManifestActivityExecutionBinding,
} from '../../execution/app-runs.js';
import {
  assertSha256Base64Url,
  sha256Base64Url,
} from '../../contracts/content-id.js';
import {
  assignmentLease,
  grantId,
  trustedNodeCapabilities,
  validateGrant,
} from './registry.js';

/** @typedef {import('./registry.js').Grant} Grant */
/** @typedef {import('./registry.js').Assignment} Assignment */
/** @typedef {{key: Buffer, cert: Buffer, peerCert: Buffer}} Credentials */
/** @typedef {{host: string, port: number}} Endpoint */
/** @typedef {import('node:tls').TLSSocket} Socket */
/** @typedef {Record<string, any>} Message */

// Evidence repeats its start and terminal frames. A maximum start therefore
// crosses three times and a maximum terminal twice. Admit both, so an ordinary
// ledger payload cannot lose its result only after the handler has run.
const MAX_BYTES = 8 * ACTIVITY_PROTOCOL_MAX_ENCODED_FRAME_BYTES;
const SESSION_MS = 30_000;

/**
 * No conversation began, or an accepted worker left before the claim. No
 * identity or placement was refused and nothing was claimed. The caller may
 * leave the work queued and try later.
 */
export class TrustedNodeUnavailableError extends Error {
  /** Never include the endpoint or a socket diagnostic. */
  constructor() {
    super('Trusted node is unavailable.');
    this.name = 'TrustedNodeUnavailableError';
  }
}

/**
 * Parse exactly one X.509 leaf certificate. Reject multi-certificate PEM
 * bundles so TLS `ca` cannot silently load an unpinned second certificate.
 * @param {unknown} certificate - One provisioned leaf.
 * @returns {X509Certificate} - Parsed single certificate.
 */
function parseSingleCertificate(certificate) {
  if (!Buffer.isBuffer(certificate) || certificate.length === 0) {
    throw new TypeError('Trusted node certificate must be a non-empty Buffer.');
  }
  const pemBeginCount = (
    certificate.toString('latin1').match(/-----BEGIN CERTIFICATE-----/g) || []
  ).length;
  if (pemBeginCount > 1) {
    throw new TypeError(
      'Trusted node certificate must contain a single leaf certificate.',
    );
  }
  return new X509Certificate(certificate);
}

/**
 * @param {Buffer} certificate - One provisioned leaf.
 * @returns {string} - Public SHA-256 pin.
 */
export function certificatePin(certificate) {
  return sha256Base64Url(parseSingleCertificate(certificate).raw);
}

/**
 * Validate and snapshot one explicit `{host, port}` endpoint so empty hosts
 * cannot fall back to Node's implicit `localhost` default.
 * @param {unknown} endpoint - Explicit host and port.
 * @param {boolean} [allowPortZero] - Whether OS port selection (`0`) is permitted.
 * @returns {Readonly<Endpoint>} - Frozen endpoint.
 */
export function validateTrustedNodeEndpoint(endpoint, allowPortZero = false) {
  if (
    !endpoint ||
    typeof endpoint !== 'object' ||
    Array.isArray(endpoint) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(endpoint))
  ) {
    throw new TypeError('Trusted node endpoint must be a plain object.');
  }
  const candidate = /** @type {Record<string, unknown>} */ (endpoint);
  assertExactKeys(candidate, ['host', 'port'], 'trusted node endpoint');
  const host = candidate.host;
  const port = candidate.port;
  if (typeof host !== 'string' || host.length === 0 || host.trim() !== host) {
    throw new TypeError(
      'Trusted node endpoint.host must be a non-empty trimmed string.',
    );
  }
  if (
    typeof port !== 'number' ||
    !Number.isSafeInteger(port) ||
    port < (allowPortZero ? 0 : 1) ||
    port > 65_535
  ) {
    throw new TypeError('Trusted node endpoint.port is invalid.');
  }
  return Object.freeze({ host, port });
}

/**
 * Validate and snapshot leaf credentials against the pinned grant identities.
 * @param {unknown} credentials - Local leaf and pinned trust anchor.
 * @param {string} local - Own enrollment pin.
 * @param {string} peer - Expected peer pin.
 * @returns {Readonly<Credentials>} - Independently buffered single-leaf credentials.
 */
export function snapshotTrustedNodeCredentials(credentials, local, peer) {
  if (
    !credentials ||
    typeof credentials !== 'object' ||
    Array.isArray(credentials) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(credentials))
  ) {
    throw new TypeError('Trusted node credentials must be a plain object.');
  }
  const candidate = /** @type {Record<string, unknown>} */ (credentials);
  assertExactKeys(
    candidate,
    ['key', 'cert', 'peerCert'],
    'trusted node credentials',
  );
  if (!Buffer.isBuffer(candidate.key) || candidate.key.length === 0) {
    throw new TypeError('Trusted node key must be a non-empty Buffer.');
  }
  const ownCert = parseSingleCertificate(candidate.cert);
  const peerLeaf = parseSingleCertificate(candidate.peerCert);
  if (
    sha256Base64Url(ownCert.raw) !== local ||
    sha256Base64Url(peerLeaf.raw) !== peer
  ) {
    throw new Error('Trusted node certificate mismatch.');
  }
  return Object.freeze({
    key: Buffer.from(candidate.key),
    cert: Buffer.from(ownCert.toString()),
    peerCert: Buffer.from(peerLeaf.toString()),
  });
}

/**
 * @param {Credentials} credentials - Local leaf and pinned trust anchor.
 * @param {string} local - Own enrollment pin.
 * @param {string} peer - Expected peer pin.
 * @returns {{key: Buffer, cert: Buffer, ca: Buffer, minVersion: 'TLSv1.3', rejectUnauthorized: true}} - Mandatory mutual TLS.
 */
function tlsOptions(credentials, local, peer) {
  const snapshot = snapshotTrustedNodeCredentials(credentials, local, peer);
  return {
    key: snapshot.key,
    cert: snapshot.cert,
    ca: snapshot.peerCert,
    rejectUnauthorized: true,
    minVersion: 'TLSv1.3',
  };
}

/**
 * @param {Socket} socket - Authenticated channel.
 * @param {string} pin - Expected leaf, not just its issuer.
 */
function verifyPeer(socket, pin) {
  const peer = socket.getPeerCertificate();
  if (
    !socket.authorized ||
    !Buffer.isBuffer(peer?.raw) ||
    sha256Base64Url(peer.raw) !== pin
  ) {
    throw new Error('Trusted node authentication failed.');
  }
}

/**
 * One assignment per connection. Bound the entire conversation as well as
 * each frame, including unterminated input. Never relay socket diagnostics.
 * @param {Socket} socket - Dedicated TLS stream.
 * @returns {{send: (message: Message) => Promise<void>, read: () => Promise<Message>}} - Ordered frames.
 */
function channel(socket) {
  const timer = socket.destroyed
    ? null
    : setTimeout(
        () => socket.destroy(new Error('Trusted node deadline.')),
        SESSION_MS,
      );
  if (timer) socket.once('close', () => clearTimeout(timer));
  socket.on('error', () => socket.destroy());
  const chunks = socket[Symbol.asyncIterator]();
  let remaining = MAX_BYTES;
  let pending = Buffer.alloc(0);
  /** @param {number} bytes - Encoded length. */
  function charge(bytes) {
    remaining -= bytes;
    if (remaining < 0) {
      socket.destroy();
      throw new Error('Trusted node session limit exceeded.');
    }
  }
  return {
    async send(message) {
      if (socket.destroyed || socket.writableEnded) {
        throw new Error('Trusted node disconnected.');
      }
      const data = `${JSON.stringify(message)}\n`;
      charge(Buffer.byteLength(data));
      await new Promise((resolve, reject) => {
        let settled = false;
        /**
         * @param {Error | null | undefined} error - Optional write or socket error.
         */
        const finish = (error) => {
          if (settled) return;
          settled = true;
          socket.off('close', onClose);
          socket.off('error', onError);
          if (error) reject(error);
          else resolve(undefined);
        };
        const onClose = () => finish(new Error('Trusted node disconnected.'));
        /**
         * @param {Error} error - Socket error.
         */
        const onError = (error) => {
          finish(error);
        };
        socket.once('close', onClose);
        socket.once('error', onError);
        socket.write(data, finish);
      });
    },
    async read() {
      const parts = [];
      let end;
      while ((end = pending.indexOf(10)) === -1) {
        parts.push(pending);
        const chunk = await chunks.next();
        if (chunk.done) throw new Error('Trusted node disconnected.');
        charge(chunk.value.length);
        pending = chunk.value;
      }
      parts.push(pending.subarray(0, end));
      const text = new TextDecoder('utf-8', { fatal: true }).decode(
        Buffer.concat(parts),
      );
      pending = pending.subarray(end + 1);
      const message = JSON.parse(text);
      if (
        !message ||
        typeof message !== 'object' ||
        Array.isArray(message) ||
        JSON.stringify(message) !== text
      ) {
        throw new Error('Invalid trusted node frame.');
      }
      return message;
    },
  };
}

/**
 * Listen only on an explicitly supplied endpoint. The worker receives a
 * single redemption capability, no ledger, provider keys or source paths.
 * @param {{listen: Endpoint, credentials: Credentials, grant: Grant, execution: import('../durable-activity-host.js').ManifestActivityExecution, consume: (lease: import('./registry.js').Lease) => Promise<string>}} options - Provisioned node.
 * @returns {Promise<{port: number, close: () => Promise<void>}>} - Owned listener.
 */
export async function openTrustedNode({
  listen,
  credentials,
  grant: policy,
  execution,
  consume,
}) {
  const grant = validateGrant(policy);
  const target = validateTrustedNodeEndpoint(listen, true);
  const binding = resolveManifestActivityExecutionBinding(execution);
  const capabilities = trustedNodeCapabilities();
  if (
    binding.identity.appId !== grant.appId ||
    binding.identity.revisionId !== grant.revisionId ||
    !getManifestActivityNames(binding.identity.manifest).includes(
      grant.activityId,
    ) ||
    !hasSameCanonicalJson(capabilities, grant.required) ||
    typeof consume !== 'function'
  )
    throw new Error('Worker does not satisfy the trusted node grant.');
  const sockets = new Set();
  /** @type {Set<Promise<void>>} */
  const sessions = new Set();

  /** @param {Socket} socket - One mutually authenticated assignment. */
  async function serve(socket) {
    const wire = channel(socket);
    verifyPeer(socket, grant.coordinatorPin);
    const controller = new AbortController();
    socket.once('close', () => controller.abort());
    const challenge = randomBytes(32).toString('base64url');
    await wire.send({
      version: 1,
      challenge,
      grantId: grantId(grant),
      capabilities,
    });
    const assignment = /** @type {Assignment} */ (await wire.read());
    if (assignment.challenge !== challenge)
      throw new Error('Stale node assignment.');
    const startFrame = validateActivityProtocolHostFrame(assignment.start);
    if (startFrame.type !== 'start')
      throw new Error('Expected activity start.');
    const lease = assignmentLease(grant, assignment);
    /** @type {{sequence: number, resolve: (value?: unknown) => void, reject: (error: unknown) => void} | undefined} */
    let receipt;
    // One reader owns the rest of the conversation. A cancellation can arrive
    // during redemption, in the handler, or before a pending log receipt.
    const receive = async () => {
      for (;;) {
        const message = await wire.read();
        if (Object.hasOwn(message, 'cancel')) {
          assertExactKeys(message, ['cancel'], 'coordinator cancellation');
          const frame = validateActivityProtocolHostFrame(message.cancel);
          if (
            frame.type !== 'cancel' ||
            frame.attemptId !== startFrame.attemptId
          )
            throw new Error('Unexpected trusted node cancellation.');
          controller.abort(frame.reason);
          continue;
        }
        if (
          !receipt ||
          !hasSameCanonicalJson(message, { acknowledged: receipt.sequence })
        )
          throw new Error('Remote activity log not acknowledged.');
        receipt.resolve();
        receipt = undefined;
      }
    };
    receive().catch((error) => {
      receipt?.reject(error);
      socket.destroy();
    });
    if (binding.execution.kind === 'prepared-source')
      await binding.execution.prepared.verifyRuntime();
    if (socket.destroyed) return;
    const expected = lease.assignmentId;
    if ((await consume(lease)) !== expected)
      throw new Error('Lease redemption not confirmed.');
    if (socket.destroyed) return;
    const evidence = await invokeManifestActivityAttemptWithStart({
      execution: binding.execution,
      activityName: grant.activityId,
      signal: controller.signal,
      startFrame,
      onComponentFrame: async (frame) => {
        if (frame.type !== 'log') return;
        const acknowledged = new Promise((resolve, reject) => {
          receipt = { sequence: Number(frame.sequence), resolve, reject };
        });
        await Promise.all([wire.send({ log: frame }), acknowledged]);
      },
    });
    await wire.send({ assignmentId: lease.assignmentId, evidence });
    socket.end();
  }

  const server = createServer(
    {
      ...tlsOptions(credentials, grant.workerPin, grant.coordinatorPin),
      handshakeTimeout: 5000,
      requestCert: true,
    },
    (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      const session = serve(socket)
        .catch(() => {
          socket.destroy();
        })
        .finally(() => {
          sessions.delete(session);
        });
      sessions.add(session);
    },
  );
  server.maxConnections = 16;
  server.listen(target.port, target.host);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing trusted node address.');
  return {
    port: address.port,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve(undefined))),
      );
      await Promise.allSettled([...sessions]);
    },
  };
}

/**
 * Verify actual placement before claiming any work. No reconnect or retry
 * inside the execution boundary; a lost result must pass through recovery.
 * @param {Endpoint} endpoint - Selected host.
 * @param {Credentials} credentials - Coordinator credentials.
 * @param {Grant} policy - Expected grant.
 * @param {AbortSignal} [admission] - Stop waiting for a worker during shutdown.
 * @returns {Promise<{challenge: string, connected: () => boolean, close: () => void, execute: (assignment: Assignment, signal: AbortSignal, onFrame: (frame: Message) => Promise<void>) => Promise<Message>}>} - Single-use dispatch.
 */
export async function connectTrustedNode(
  endpoint,
  credentials,
  policy,
  admission,
) {
  const grant = validateGrant(policy);
  const target = validateTrustedNodeEndpoint(endpoint, false);
  const socket = connect({
    ...tlsOptions(credentials, grant.coordinatorPin, grant.workerPin),
    host: target.host,
    port: target.port,
    ...(isIP(target.host) === 0 ? { servername: target.host } : {}),
  });
  const wire = channel(socket);
  const close = () => {
    socket.destroy();
  };
  let reached = false;
  socket.once('connect', () => {
    reached = true;
  });
  // An error, unlike a bare close, settles both the handshake and the hello.
  const withdraw = () => {
    socket.destroy(new Error('Trusted node admission stopped.'));
  };
  admission?.addEventListener('abort', withdraw, { once: true });
  if (admission?.aborted) withdraw();
  try {
    await once(socket, 'secureConnect');
    verifyPeer(socket, grant.workerPin);
    const hello = await wire.read();
    assertExactKeys(
      hello,
      ['version', 'challenge', 'grantId', 'capabilities'],
      'worker hello',
    );
    assertSha256Base64Url(hello.challenge);
    const challenge = hello.challenge;
    if (
      hello.version !== 1 ||
      hello.grantId !== grantId(grant) ||
      !hasSameCanonicalJson(hello.capabilities, grant.required)
    )
      throw new Error('Ineligible trusted node.');
    let used = false;
    return {
      challenge,
      close,
      connected: () =>
        !socket.destroyed && !socket.readableEnded && !socket.writableEnded,
      async execute(assignment, signal, onFrame) {
        const drained = () =>
          signal.reason instanceof ResidentWorkerDrainExpired;
        if (used || drained() || assignment.challenge !== challenge)
          throw new Error('Invalid trusted session.');
        used = true;
        // A drain is only a physical stop; its outcome stays unknown. Deliver
        // an operator's durable cancellation as the protocol's cancel frame,
        // then keep reading: only the worker can prove how its handler ended.
        const interrupt = () => {
          if (drained()) {
            close();
            return;
          }
          const cancel = {
            protocol: ACTIVITY_PROTOCOL_NAME,
            protocolVersion: ACTIVITY_PROTOCOL_VERSION,
            type: 'cancel',
            attemptId: assignment.start.attemptId,
            reason: serializeActivityAttemptError(
              signal.reason,
              'cancel-requested',
            ),
          };
          wire.send({ cancel }).catch(close);
        };
        try {
          const { assignmentId } = assignmentLease(grant, assignment);
          const sent = wire.send(assignment);
          signal.addEventListener('abort', interrupt, { once: true });
          if (signal.aborted) interrupt();
          await sent;
          for (;;) {
            const reply = await wire.read();
            if (Object.hasOwn(reply, 'log')) {
              assertExactKeys(reply, ['log'], 'worker log');
              const frame = validateActivityProtocolComponentFrame(reply.log);
              if (
                frame.type !== 'log' ||
                frame.attemptId !== assignment.start.attemptId
              ) {
                throw new Error('Unexpected trusted node log.');
              }
              await onFrame(frame);
              await wire.send({ acknowledged: frame.sequence });
              continue;
            }
            assertExactKeys(
              reply,
              ['assignmentId', 'evidence'],
              'worker result',
            );
            if (reply.assignmentId !== assignmentId)
              throw new Error('Unexpected trusted node result.');
            return reply.evidence;
          }
        } finally {
          signal.removeEventListener('abort', interrupt);
          close();
        }
      },
    };
  } catch {
    close();
    if (!reached || admission?.aborted) throw new TrustedNodeUnavailableError();
    throw new Error('Trusted node authentication or placement failed.');
  } finally {
    admission?.removeEventListener('abort', withdraw);
  }
}
