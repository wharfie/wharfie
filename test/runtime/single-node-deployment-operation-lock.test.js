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

function makeServerFactory() {
  const bound = new Set();
  const createServer = () => {
    const server = new EventEmitter();
    /** @type {number|undefined} */
    let port;
    return Object.assign(server, {
      /** @param {{port: number}} options */
      listen(options) {
        port = options.port;
        queueMicrotask(() => {
          if (bound.has(port)) {
            const error = new Error('address in use');
            /** @type {NodeJS.ErrnoException} */ (error).code = 'EADDRINUSE';
            server.emit('error', error);
            return;
          }
          bound.add(port);
          server.emit('listening');
        });
      },
      /** @param {(error?: Error) => void} callback */
      close(callback) {
        if (port !== undefined) bound.delete(port);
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

/**
 * Independently reproduce the v1 endpoint. Pick a different fixture deployment
 * if another test or application already has the port before setup.
 * @param {net.Server} server
 */
async function listenOnLegacyPort(server) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const id = deploymentInstanceId(`lock-${randomUUID()}`);
    const digest = createHash('sha256')
      .update(`wharfie:single-node-deployment-operation-lock:v1\0${id}`)
      .digest();
    const port = 49_152 + (digest.readUInt16BE(0) % 16_384);
    try {
      server.listen({ host: '127.0.0.1', port, exclusive: true });
      await once(server, 'listening');
      return { id, port };
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EADDRINUSE')
        throw error;
    }
  }
  throw new Error('Could not reserve a deployment lock test port.');
}

describe('single-node deployment operation lock', () => {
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
      const { id, port } = await listenOnLegacyPort(server);
      try {
        await expect(
          acquireSingleNodeDeploymentOperationLock(id),
        ).rejects.toMatchObject({
          name: 'SingleNodeDeploymentOperationBusyError',
          code: 'WHARFIE_SINGLE_NODE_DEPLOYMENT_OPERATION_BUSY',
          message: `The deployment lock port 127.0.0.1:${port} is in use. Check which process is using this TCP port and retry when it is free.`,
        });
        expect(connected).not.toHaveBeenCalled();
      } finally {
        await server[Symbol.asyncDispose]();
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

  it('propagates a non-contention bind error unchanged', async () => {
    const denied = Object.assign(new Error('permission denied'), {
      code: 'EACCES',
    });
    const server = net.createServer();
    jest.spyOn(server, 'listen').mockImplementation(() => {
      queueMicrotask(() => server.emit('error', denied));
      return server;
    });
    await expect(
      acquireSingleNodeDeploymentOperationLock(deploymentInstanceId(), {
        createServer: () => server,
      }),
    ).rejects.toBe(denied);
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
