import { createHash } from 'node:crypto';
import net from 'node:net';

import { assertSingleNodeDeploymentInstanceId } from './single-node-deployment-identity.js';

const LOCK_HOST = '127.0.0.1';
const PORT_COUNT = 16_384;
const LOCK_DOMAIN = 'wharfie:single-node-deployment-operation-lock';

/**
 * Read-only command that lists the local holder of a lock endpoint. Match the
 * port without an address or listening-state filter: a wildcard listener or an
 * outgoing connection can also hold it.
 * @param {number|string} address - TCP port or Linux abstract address.
 * @returns {string} - Command for the current platform.
 */
function holderCommand(address) {
  if (typeof address === 'string') {
    return `sudo ss -xap | grep -F '@${address.slice(1)}'`;
  }
  if (process.platform === 'linux') {
    return `sudo ss -tanp 'sport = :${address}'`;
  }
  if (process.platform === 'win32') {
    return `netstat -ano | findstr ":${address}"`;
  }
  return `sudo lsof -nP -iTCP:${address}`;
}

/** EADDRINUSE establishes contention, not the identity of the owner. */
export class SingleNodeDeploymentOperationBusyError extends Error {
  /**
   * @param {number|string} address - TCP port or Linux abstract address.
   * @param {'v1'|'v2'} version - Lock generation that could not be bound.
   */
  constructor(address, version) {
    const generation = version === 'v1' ? 'legacy (v1)' : 'current (v2)';
    const endpoint =
      typeof address === 'string'
        ? `socket @${address.slice(1)}`
        : `port ${LOCK_HOST}:${address}`;
    super(
      `The ${generation} deployment lock ${endpoint} is in use. Wharfie cannot tell which process holds it. To find out, run: ${holderCommand(address)}\nRetry when the address is free.`,
    );
    this.name = 'SingleNodeDeploymentOperationBusyError';
    this.code = 'WHARFIE_SINGLE_NODE_DEPLOYMENT_OPERATION_BUSY';
  }
}

/**
 * The controller's network namespace and the deployment ID are the entire
 * scope. Never include the user, data root, artifact or a runtime-selected salt.
 * @param {string} deploymentInstanceId - Canonical instance identity.
 * @param {'v1'|'v2'} version - Wire-compatible lock generation.
 * @returns {{path: string}|{host: string, port: number}} - One mandatory bind.
 */
function lockEndpoint(deploymentInstanceId, version) {
  const digest = createHash('sha256')
    .update(`${LOCK_DOMAIN}:${version}\0${deploymentInstanceId}`, 'utf8')
    .digest();
  if (version === 'v2' && process.platform === 'linux') {
    return { path: `\0wharfie-lock-${digest.toString('base64url')}` };
  }
  // Keep v1 byte-for-byte. On hosts without Linux abstract sockets v2
  // uses 16384–32767, below the default ephemeral ranges on macOS/Windows.
  const firstPort = version === 'v1' ? 49_152 : 16_384;
  return {
    host: LOCK_HOST,
    port: firstPort + (digest.readUInt16BE(0) % PORT_COUNT),
  };
}

/**
 * @param {import('node:net').Server} server - Bound server.
 * @returns {Promise<void>} - Settles after close.
 */
function closeServer(server) {
  return new Promise((resolve, reject) => {
    try {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        /** @type {{code?: unknown}} */ (error).code ===
          'ERR_SERVER_NOT_RUNNING'
      ) {
        resolve();
      } else {
        reject(error);
      }
    }
  });
}

/**
 * Bridge v1-only packaged controllers to v2. We must own BOTH endpoints
 * throughout the operation. Even a known unrelated listener could exit and
 * let a v1 controller in after a failed bind. Retire v1 only when v1-only
 * controllers are excluded from the supported upgrade path.
 *
 * Both locks are kernel-reaped on process death. Neither grants authority:
 * the durable journal and provider ownership evidence remain authoritative.
 * @param {unknown} deploymentInstanceId - Stable deployment identity.
 * @param {{createServer?: typeof net.createServer}} [dependencies] - Test seam.
 * @returns {Promise<() => Promise<void>>} - Idempotent release callback.
 */
export async function acquireSingleNodeDeploymentOperationLock(
  deploymentInstanceId,
  dependencies = {},
) {
  assertSingleNodeDeploymentInstanceId(
    deploymentInstanceId,
    'singleNodeDeploymentOperationLock.deploymentInstanceId',
  );
  if (
    dependencies === null ||
    typeof dependencies !== 'object' ||
    Array.isArray(dependencies) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(dependencies)) ||
    Reflect.ownKeys(dependencies).some((key) => key !== 'createServer') ||
    (dependencies.createServer !== undefined &&
      typeof dependencies.createServer !== 'function')
  ) {
    throw new TypeError(
      'singleNodeDeploymentOperationLock dependencies are invalid.',
    );
  }
  const createServer = dependencies.createServer ?? net.createServer;
  const current = await bindLock(deploymentInstanceId, 'v2', createServer);
  /** @type {net.Server} */
  let legacy;
  try {
    legacy = await bindLock(deploymentInstanceId, 'v1', createServer);
  } catch (error) {
    await closeServer(current).catch(() => undefined);
    throw error;
  }

  /** @returns {Promise<void>} - Release both even if one close fails. */
  async function release() {
    try {
      await closeServer(legacy);
    } finally {
      await closeServer(current);
    }
  }
  /** @type {Promise<void>|undefined} */
  let releasePromise;
  return () => {
    releasePromise ??= release();
    return releasePromise;
  };
}

/**
 * @param {string} deploymentInstanceId - Canonical instance identity.
 * @param {'v1'|'v2'} version - Lock generation to bind.
 * @param {typeof net.createServer} createServer - Server factory.
 * @returns {Promise<net.Server>} - Owned, listening server.
 */
async function bindLock(deploymentInstanceId, version, createServer) {
  const endpoint = lockEndpoint(deploymentInstanceId, version);
  const server = createServer((socket) => socket.destroy());
  if (
    !server ||
    typeof server !== 'object' ||
    typeof server.listen !== 'function' ||
    typeof server.close !== 'function' ||
    typeof server.once !== 'function' ||
    typeof server.on !== 'function' ||
    typeof server.removeListener !== 'function' ||
    typeof server.unref !== 'function'
  ) {
    throw new TypeError(
      'singleNodeDeploymentOperationLock server is not supported.',
    );
  }
  server.on('error', () => undefined);
  try {
    await new Promise((resolve, reject) => {
      /** @param {Error} error - Bind failure. */
      function onError(error) {
        cleanup();
        reject(error);
      }
      /** Finish a successful bind. */
      function onListening() {
        cleanup();
        resolve(undefined);
      }
      /** Remove temporary bind listeners. */
      function cleanup() {
        server.removeListener('error', onError);
        server.removeListener('listening', onListening);
      }
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen({ ...endpoint, exclusive: true });
    });
    server.unref();
    return server;
  } catch (error) {
    await closeServer(server).catch(() => undefined);
    if (
      error &&
      typeof error === 'object' &&
      /** @type {{code?: unknown}} */ (error).code === 'EADDRINUSE'
    ) {
      throw new SingleNodeDeploymentOperationBusyError(
        'path' in endpoint ? endpoint.path : endpoint.port,
        version,
      );
    }
    throw error;
  }
}

export default {
  SingleNodeDeploymentOperationBusyError,
  acquireSingleNodeDeploymentOperationLock,
};
