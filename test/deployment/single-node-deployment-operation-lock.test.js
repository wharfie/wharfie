import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, jest } from '@jest/globals';

import {
  SingleNodeDeploymentOperationBusyError,
  acquireSingleNodeDeploymentOperationLock,
} from '../../src/core/runtime/single-node-deployment-operation-lock.js';
import { getSingleNodeDeploymentInstanceId } from '../../src/core/runtime/single-node-deployment-identity.js';
import {
  SINGLE_NODE_DEPLOYMENT_MODE,
  SINGLE_NODE_MACHINE,
  createSingleNodeDeploymentIntent,
} from '../../src/core/runtime/single-node-deployment-intent.js';

/** @param {net.ListenOptions[]} [attempts] */
function makeServerFactory(attempts = []) {
  const bound = new Set();
  const createServer = () => {
    const server = new EventEmitter();
    /** @type {number|string|undefined} */
    let owned;
    return Object.assign(server, {
      /** @param {net.ListenOptions} options */
      listen(options) {
        attempts.push(options);
        const address = options.path ?? options.port;
        queueMicrotask(() => {
          if (bound.has(address)) {
            const error = new Error('address in use');
            /** @type {NodeJS.ErrnoException} */ (error).code = 'EADDRINUSE';
            server.emit('error', error);
            return;
          }
          bound.add(address);
          owned = address;
          server.emit('listening');
        });
      },
      /** @param {(error?: Error) => void} callback */
      close(callback) {
        if (owned !== undefined) bound.delete(owned);
        queueMicrotask(() => callback());
      },
      unref() {},
    });
  };
  return /** @type {typeof import('node:net').createServer} */ (
    /** @type {unknown} */ (createServer)
  );
}

function deploymentInstanceId(deployment = 'hello-production') {
  return getSingleNodeDeploymentInstanceId(
    createSingleNodeDeploymentIntent({
      deployment: { id: deployment },
      appId: 'hello-app',
      target: {
        nodeVersion: '24.13.1',
        platform: 'linux',
        architecture: 'x64',
        libc: 'glibc',
      },
      mode: SINGLE_NODE_DEPLOYMENT_MODE,
      machine: SINGLE_NODE_MACHINE,
      access: {
        kind: 'public-ssh',
        allowedIpv4: ['203.0.113.7/32'],
      },
      provider: { kind: 'hetzner', location: 'fsn1' },
    }),
  );
}

/** @param {string} id */
function legacyEndpoint(id) {
  const digest = createHash('sha256')
    .update(`wharfie:single-node-deployment-operation-lock:v1\0${id}`)
    .digest();
  const port = 49_152 + (digest.readUInt16BE(0) % 16_384);
  return { host: '127.0.0.1', port, exclusive: true };
}

/** @param {string} id */
function currentEndpoint(id) {
  const digest = createHash('sha256')
    .update(`wharfie:single-node-deployment-operation-lock:v2\0${id}`)
    .digest();
  if (process.platform === 'linux') {
    return {
      path: `\0wharfie-lock-${digest.toString('base64url')}`,
      exclusive: true,
    };
  }
  const port = 16_384 + (digest.readUInt16BE(0) % 16_384);
  return { host: '127.0.0.1', port, exclusive: true };
}

/** @param {net.Server} server @param {net.ListenOptions} endpoint */
async function listen(server, endpoint) {
  server.listen(endpoint);
  await once(server, 'listening');
}

/**
 * Pick another fixture deployment if either address is already in use.
 * @param {net.Server} legacy
 * @param {net.Server} current
 */
async function reserveEndpoints(legacy, current) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const id = deploymentInstanceId(`lock-${randomUUID()}`);
    const endpoint = legacyEndpoint(id);
    try {
      await listen(legacy, endpoint);
      await listen(current, currentEndpoint(id));
      return { id, port: endpoint.port };
    } catch (error) {
      if (legacy.listening) await legacy[Symbol.asyncDispose]();
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EADDRINUSE')
        throw error;
    }
  }
  throw new Error('Could not reserve a deployment lock test port.');
}

describe('single-node deployment operation lock', () => {
  it.each(['linux', 'darwin', 'win32'])(
    'pins both lock generations for the #184 deployment on %s',
    async (platform) => {
      const original = process.platform;
      /** @type {net.ListenOptions[]} */
      const attempts = [];
      Object.defineProperty(process, 'platform', { value: platform });
      try {
        const release = await acquireSingleNodeDeploymentOperationLock(
          'wsnd1_gZbNBhSYokWF5Lltr21MMgfjMMVF9DcxB3_Kk7ismc8',
          { createServer: makeServerFactory(attempts) },
        );
        await release();
      } finally {
        Object.defineProperty(process, 'platform', { value: original });
      }
      expect(attempts).toEqual([
        platform === 'linux'
          ? {
              path: '\0wharfie-lock-E2NOv2Ar-1ZPpTpbRYj-hA5eeAI1YF0h-SOC6g-Avr8',
              exclusive: true,
            }
          : { host: '127.0.0.1', port: 21347, exclusive: true },
        { host: '127.0.0.1', port: 49629, exclusive: true },
      ]);
    },
  );

  it.each([
    [
      'an unrelated service',
      (/** @type {net.Socket} */ socket) => socket.end('hello\n'),
    ],
    [
      'a legacy v1 holder',
      (/** @type {net.Socket} */ socket) => socket.destroy(),
    ],
  ])(
    'reports the occupied endpoint without identifying or probing %s',
    async (_owner, accept) => {
      const connected = jest.fn(accept);
      const server = net.createServer(connected);
      const successor = net.createServer();
      const { id, port } = await reserveEndpoints(server, successor);
      try {
        await successor[Symbol.asyncDispose]();
        await expect(
          acquireSingleNodeDeploymentOperationLock(id),
        ).rejects.toMatchObject({
          name: 'SingleNodeDeploymentOperationBusyError',
          code: 'WHARFIE_SINGLE_NODE_DEPLOYMENT_OPERATION_BUSY',
          message: expect.stringContaining(
            `The legacy (v1) deployment lock port 127.0.0.1:${port} is in use.`,
          ),
        });
        expect(connected).not.toHaveBeenCalled();
        // A failed bridge acquisition must have released v2. Its successor
        // endpoint can be bound independently of the occupied ephemeral port.
        await listen(successor, currentEndpoint(id));
      } finally {
        if (successor.listening) await successor[Symbol.asyncDispose]();
        await server[Symbol.asyncDispose]();
      }
    },
  );

  it.each([
    [
      'linux',
      'socket @wharfie-lock-E2NOv2Ar-1ZPpTpbRYj-hA5eeAI1YF0h-SOC6g-Avr8',
      "sudo ss -xap | grep -F '@wharfie-lock-E2NOv2Ar-1ZPpTpbRYj-hA5eeAI1YF0h-SOC6g-Avr8'",
      "sudo ss -tanp 'sport = :49629'",
    ],
    [
      'darwin',
      'port 127.0.0.1:21347',
      'sudo lsof -nP -iTCP:21347',
      'sudo lsof -nP -iTCP:49629',
    ],
    [
      'win32',
      'port 127.0.0.1:21347',
      'netstat -ano | findstr ":21347"',
      'netstat -ano | findstr ":49629"',
    ],
  ])(
    'names the busy lock generation and a local holder lookup on %s',
    async (platform, current, currentCommand, legacyCommand) => {
      const id = 'wsnd1_gZbNBhSYokWF5Lltr21MMgfjMMVF9DcxB3_Kk7ismc8';
      const original = process.platform;
      Object.defineProperty(process, 'platform', { value: platform });
      try {
        for (const [endpoint, lock, command] of /** @type {const} */ ([
          [
            currentEndpoint(id),
            `current (v2) deployment lock ${current}`,
            currentCommand,
          ],
          [
            legacyEndpoint(id),
            'legacy (v1) deployment lock port 127.0.0.1:49629',
            legacyCommand,
          ],
        ])) {
          const createServer = makeServerFactory();
          await listen(createServer(), endpoint);
          await expect(
            acquireSingleNodeDeploymentOperationLock(id, { createServer }),
          ).rejects.toMatchObject({
            message: `The ${lock} is in use. Wharfie cannot tell which process holds it. To find out, run: ${command}\nRetry when the address is free.`,
          });
        }
      } finally {
        Object.defineProperty(process, 'platform', { value: original });
      }
    },
  );

  // Exercise the portable TCP mapping with real sockets on Linux CI too.
  // Only the endpoint selection is simulated, never the kernel bind.
  it.each(
    process.platform === 'linux' ? ['linux', 'darwin'] : [process.platform],
  )(
    'refuses a busy v2 endpoint with v1 free, then releases both (%s mapping)',
    async (platform) => {
      const original = process.platform;
      const connected = jest.fn((/** @type {net.Socket} */ socket) =>
        socket.destroy(),
      );
      const current = net.createServer(connected);
      const legacy = net.createServer();
      Object.defineProperty(process, 'platform', { value: platform });
      try {
        const { id } = await reserveEndpoints(legacy, current);
        const endpoint = currentEndpoint(id);
        await legacy[Symbol.asyncDispose]();
        await expect(
          acquireSingleNodeDeploymentOperationLock(id),
        ).rejects.toMatchObject({
          code: 'WHARFIE_SINGLE_NODE_DEPLOYMENT_OPERATION_BUSY',
          message: expect.stringContaining(
            endpoint.path
              ? `The current (v2) deployment lock socket @${endpoint.path.slice(1)} is in use.`
              : `The current (v2) deployment lock port 127.0.0.1:${endpoint.port} is in use.`,
          ),
        });
        expect(connected).not.toHaveBeenCalled();
        await current[Symbol.asyncDispose]();
        const release = await acquireSingleNodeDeploymentOperationLock(id);
        try {
          await expect(listen(current, endpoint)).rejects.toMatchObject({
            code: 'EADDRINUSE',
          });
        } finally {
          await release();
        }
        await listen(current, endpoint);
        await listen(legacy, legacyEndpoint(id));
      } finally {
        Object.defineProperty(process, 'platform', { value: original });
        if (legacy.listening) await legacy[Symbol.asyncDispose]();
        if (current.listening) await current[Symbol.asyncDispose]();
      }
    },
  );

  it('excludes a controller with a different data root until the owner dies', async () => {
    const lockModule = new URL(
      '../../src/core/runtime/single-node-deployment-operation-lock.js',
      import.meta.url,
    );
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `
          import { acquireSingleNodeDeploymentOperationLock as acquire,
            SingleNodeDeploymentOperationBusyError } from ${JSON.stringify(lockModule.href)};
          let heldId = null;
          for (const id of process.argv.slice(1)) {
            try {
              await acquire(id);
            } catch (error) {
              if (error instanceof SingleNodeDeploymentOperationBusyError) continue;
              throw error;
            }
            heldId = id;
            break;
          }
          process.on('disconnect', () => process.exit());
          process.send(heldId);
        `,
        ...Array.from({ length: 10 }, () =>
          deploymentInstanceId(`lock-${randomUUID()}`),
        ),
      ],
      {
        env: {
          ...process.env,
          WHARFIE_DATA_ROOT: join(tmpdir(), 'controller-a'),
        },
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      },
    );
    // Even a spawn error must not settle cleanup before IPC has closed.
    const closed = new Promise((resolve) => {
      child.once('close', () => resolve(undefined));
    });
    const readiness = new AbortController();
    const timeout = setTimeout(() => readiness.abort(), 15_000);
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      WHARFIE_DATA_ROOT: join(tmpdir(), 'controller-b'),
    });
    try {
      const message = await Promise.race([
        once(child, 'message', { signal: readiness.signal }),
        closed,
      ]);
      if (!message) {
        throw new Error(
          `Deployment lock holder closed before reporting readiness (code ${child.exitCode}, signal ${child.signalCode}).`,
        );
      }
      const [id] = message;
      if (id === null) {
        throw new Error('All ten deployment lock test ports were in use.');
      }
      expect(id).toEqual(expect.stringMatching(/^wsnd1_/u));
      // Neither a legacy executable nor a future v2-only executable can
      // enter while the bridge is running, independently of its data root.
      for (const endpoint of [legacyEndpoint(id), currentEndpoint(id)]) {
        const contender = net.createServer();
        try {
          await expect(listen(contender, endpoint)).rejects.toMatchObject({
            code: 'EADDRINUSE',
          });
        } finally {
          if (contender.listening) await contender[Symbol.asyncDispose]();
        }
      }
      await expect(
        acquireSingleNodeDeploymentOperationLock(id),
      ).rejects.toBeInstanceOf(SingleNodeDeploymentOperationBusyError);
      expect(child.kill('SIGKILL')).toBe(true);
      await closed;
      const release = await acquireSingleNodeDeploymentOperationLock(id);
      await release();
    } finally {
      clearTimeout(timeout);
      readiness.abort();
      env.restore();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      await closed;
    }
  }, 30_000);

  it.each([1, 2])(
    'fails closed on bind %i and cleans up all attempts',
    async (failure) => {
      const denied = Object.assign(new Error('permission denied'), {
        code: 'EACCES',
      });
      const create = makeServerFactory();
      const current = create();
      const legacy = create();
      const closeCurrent = jest.spyOn(current, 'close');
      const closeLegacy = jest.spyOn(legacy, 'close');
      const failing = failure === 1 ? current : legacy;
      jest.spyOn(failing, 'listen').mockImplementation(() => {
        if (failure === 2) throw denied;
        queueMicrotask(() => failing.emit('error', denied));
        return failing;
      });
      let attempts = 0;
      await expect(
        acquireSingleNodeDeploymentOperationLock(deploymentInstanceId(), {
          createServer: () => (++attempts === 1 ? current : legacy),
        }),
      ).rejects.toBe(denied);
      expect(attempts).toBe(failure);
      expect(closeCurrent).toHaveBeenCalledTimes(1);
      expect(closeLegacy).toHaveBeenCalledTimes(failure - 1);
    },
  );

  it('releases v2 exactly once even when closing v1 fails', async () => {
    const create = makeServerFactory();
    const current = create();
    const legacy = create();
    const closeCurrent = jest.spyOn(current, 'close');
    const error = new Error('close failed');
    const closeLegacy = jest.spyOn(legacy, 'close').mockImplementation(() => {
      throw error;
    });
    let attempts = 0;
    const release = await acquireSingleNodeDeploymentOperationLock(
      deploymentInstanceId(),
      {
        createServer: () => (++attempts === 1 ? current : legacy),
      },
    );
    const first = release();
    expect(release()).toBe(first);
    await expect(first).rejects.toBe(error);
    expect(closeCurrent).toHaveBeenCalledTimes(1);
    expect(closeLegacy).toHaveBeenCalledTimes(1);
  });

  it('excludes another local coordinator and is reaped on release', async () => {
    const id = deploymentInstanceId();
    const createServer = makeServerFactory();
    const release = await acquireSingleNodeDeploymentOperationLock(id, {
      createServer,
    });
    try {
      await expect(
        acquireSingleNodeDeploymentOperationLock(id, { createServer }),
      ).rejects.toBeInstanceOf(SingleNodeDeploymentOperationBusyError);
    } finally {
      await release();
      await release();
    }

    const releaseAgain = await acquireSingleNodeDeploymentOperationLock(id, {
      createServer,
    });
    await releaseAgain();
  });

  it('uses distinct locks for distinct deployment placements', async () => {
    const createServer = makeServerFactory();
    const first = await acquireSingleNodeDeploymentOperationLock(
      deploymentInstanceId('hello-production'),
      { createServer },
    );
    const second = await acquireSingleNodeDeploymentOperationLock(
      deploymentInstanceId('hello-staging'),
      { createServer },
    );
    expect(first).toEqual(expect.any(Function));
    expect(second).toEqual(expect.any(Function));
    await first();
    await second();
  });

  it('rejects a noncanonical deployment identity', async () => {
    await expect(
      acquireSingleNodeDeploymentOperationLock('hello-production'),
    ).rejects.toThrow(/canonical wsnd1_/iu);
  });
});
