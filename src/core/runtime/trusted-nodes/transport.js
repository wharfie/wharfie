import { randomBytes, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { connect, createServer } from 'node:tls';

import {
  assertExactKeys,
  hasSameCanonicalJson,
} from '../../lib/ledger/execution-ledger-contract.js';
import {
  validateActivityProtocolHostFrame,
  validateActivityProtocolComponentFrame,
} from '../activity-protocol.js';
import {
  getManifestActivityNames,
  invokeManifestActivityAttemptWithStart,
  resolveManifestActivityExecutionBinding,
} from '../app-runs.js';
import { assertSha256Base64Url, sha256Base64Url } from '../content-id.js';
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

const MAX_BYTES = 2 * 1024 * 1024;
const SESSION_MS = 30_000;

/**
 * @param {Buffer} certificate - One provisioned leaf.
 * @returns {string} - Public SHA-256 pin.
 */
export function certificatePin(certificate) {
  return sha256Base64Url(new X509Certificate(certificate).raw);
}

/**
 * @param {Credentials} credentials - Local leaf and pinned trust anchor.
 * @param {string} local - Own enrollment pin.
 * @param {string} peer - Expected peer pin.
 * @returns {{key: Buffer, cert: Buffer, ca: Buffer, minVersion: 'TLSv1.3', rejectUnauthorized: true}} - Mandatory mutual TLS.
 */
function tlsOptions({ key, cert, peerCert }, local, peer) {
  if (certificatePin(cert) !== local || certificatePin(peerCert) !== peer) {
    throw new Error('Trusted node certificate mismatch.');
  }
  return {
    key,
    cert,
    ca: peerCert,
    rejectUnauthorized: true,
    minVersion: 'TLSv1.3',
  };
}

/**
 * @param {Socket} socket - Authenticated channel.
 * @param {string} pin - Expected leaf, not just its issuer.
 */
function verifyPeer(socket, pin) {
  if (
    !socket.authorized ||
    sha256Base64Url(socket.getPeerCertificate().raw) !== pin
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
  const timer = setTimeout(
    () => socket.destroy(new Error('Trusted node deadline.')),
    SESSION_MS,
  );
  socket.once('close', () => clearTimeout(timer));
  socket.on('error', () => socket.destroy());
  const chunks = socket[Symbol.asyncIterator]();
  let remaining = MAX_BYTES;
  let pending = Buffer.alloc(0);
  /** @param {number} bytes - Encoded length. */
  function charge(bytes) {
    remaining -= bytes;
    if (remaining < 0) throw new Error('Trusted node session limit exceeded.');
  }
  return {
    async send(message) {
      const data = `${JSON.stringify(message)}\n`;
      charge(Buffer.byteLength(data));
      await new Promise((resolve, reject) => {
        socket.write(data, (error) =>
          error ? reject(error) : resolve(undefined),
        );
      });
    },
    async read() {
      let end;
      while ((end = pending.indexOf(10)) === -1) {
        const chunk = await chunks.next();
        if (chunk.done) throw new Error('Trusted node disconnected.');
        charge(chunk.value.length);
        pending = Buffer.concat([pending, chunk.value]);
      }
      const text = new TextDecoder('utf-8', { fatal: true }).decode(
        pending.subarray(0, end),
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
  const binding = resolveManifestActivityExecutionBinding(execution);
  const capabilities = trustedNodeCapabilities();
  if (
    binding.identity.appId !== grant.appId ||
    binding.identity.revisionId !== grant.revisionId ||
    !getManifestActivityNames(binding.identity.manifest).includes(
      grant.activityId,
    ) ||
    !hasSameCanonicalJson(capabilities, grant.required) ||
    typeof consume !== 'function' ||
    !listen.host
  )
    throw new Error('Worker does not satisfy the trusted node grant.');
  const sockets = new Set();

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
    if (binding.execution.kind === 'prepared-source')
      await binding.execution.prepared.verifyRuntime();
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
        await wire.send({ log: frame });
        const ack = await wire.read();
        if (!hasSameCanonicalJson(ack, { acknowledged: frame.sequence })) {
          throw new Error('Remote activity log not acknowledged.');
        }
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
      serve(socket).catch(() => socket.destroy());
    },
  );
  server.maxConnections = 16;
  server.listen(listen.port, listen.host);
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
    },
  };
}

/**
 * Verify actual placement before claiming any work. No reconnect or retry
 * inside the execution boundary; a lost result must pass through recovery.
 * @param {Endpoint} endpoint - Selected host.
 * @param {Credentials} credentials - Coordinator credentials.
 * @param {Grant} grant - Expected grant.
 * @returns {Promise<{challenge: string, connected: () => boolean, close: () => void, execute: (assignment: Assignment, signal: AbortSignal, onFrame: (frame: Message) => Promise<void>) => Promise<Message>}>} - Single-use dispatch.
 */
export async function connectTrustedNode(endpoint, credentials, grant) {
  const socket = connect({
    ...tlsOptions(credentials, grant.coordinatorPin, grant.workerPin),
    host: endpoint.host,
    port: endpoint.port,
  });
  const wire = channel(socket);
  const close = () => {
    socket.destroy();
  };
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
      connected: () => !socket.destroyed && !socket.readableEnded,
      async execute(assignment, signal, onFrame) {
        if (used || signal.aborted || assignment.challenge !== challenge)
          throw new Error('Invalid trusted session.');
        used = true;
        signal.addEventListener('abort', close, { once: true });
        try {
          const { assignmentId } = assignmentLease(grant, assignment);
          await wire.send(assignment);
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
          signal.removeEventListener('abort', close);
          close();
        }
      },
    };
  } catch {
    close();
    throw new Error('Trusted node authentication or placement failed.');
  }
}
