/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
} from 'node:fs';
import { once } from 'node:events';
import net from 'node:net';
import v8 from 'node:v8';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, jest, test } from '@jest/globals';

import {
  createControlDBClient,
  resolveExecutionPayloadStoreId,
  yieldToLocalStoreHost,
} from '../../src/storage/db.js';
import {
  LocalStoreHostReadError,
  LocalStoreHostedError,
  acquireLocalStoreHost,
  connectLocalStoreHost,
  findLocalStoreHost,
  isLocalStoreHostClient,
} from '../../src/storage/local-store-host.js';
import { withExecutionLedger } from '../../src/service/execution-ledger-store.js';
import { routeLocalResidentMutation } from '../../src/service/resident-activity-worker.js';

const CHILD = fileURLToPath(
  new URL('../fixtures/local-store-host-child.js', import.meta.url),
);
const READER = fileURLToPath(
  new URL('../fixtures/local-store-host-reader.js', import.meta.url),
);
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const describeOnUnix = process.platform === 'win32' ? describe.skip : describe;
/** @type {Array<() => Promise<void>>} */
const cleanups = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function createRoot() {
  const root = mkdtempSync(join(tmpdir(), 'wharfie-local-store-host-unit-'));
  cleanups.push(async () => rmSync(root, { recursive: true, force: true }));
  return root;
}

function gate() {
  /** @type {() => void} */
  let release = () => undefined;
  const promise = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  return { promise, release };
}

/** @param {string} sk */
function recordKey(sk) {
  return {
    tableName: 'records',
    keyName: 'pk',
    keyValue: 'item',
    sortKeyName: 'sk',
    sortKeyValue: sk,
  };
}

/** @param {string} endpoint @param {number} version @param {string} storeRoot */
async function rejectedOpen(endpoint, version, storeRoot) {
  const socket = net.createConnection(endpoint);
  await once(socket, 'connect');
  const body = Buffer.from(
    JSON.stringify({ version, kind: 'open', storeRoot }),
  );
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.byteLength, 0);
  socket.end(Buffer.concat([header, body]));
  /** @type {Buffer[]} */
  const chunks = [];
  for await (const chunk of socket) chunks.push(chunk);
  const frame = Buffer.concat(chunks);
  expect(frame.readUInt32BE(0)).toBe(frame.length - 4);
  return v8.deserialize(frame.subarray(4));
}

/** @param {string} storePath @param {number} [serveDelayMs] @param {string[]} [nodeArgs] @param {number} [bulkRecords] */
async function startHostChild(
  storePath,
  serveDelayMs = 0,
  nodeArgs = [],
  bulkRecords = 0,
) {
  const child = spawn(
    process.execPath,
    [...nodeArgs, CHILD, storePath, String(serveDelayMs), String(bulkRecords)],
    { cwd: REPO_ROOT, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let stderr = '';
  child.stderr?.on('data', (chunk) => {
    stderr += String(chunk);
  });
  const exited = new Promise((resolve) => child.once('close', resolve));
  const lines = createInterface({
    input: /** @type {import('node:stream').Readable} */ (child.stdout),
  })[Symbol.asyncIterator]();
  const next = async () => {
    const line = await lines.next();
    if (line.done) throw new Error(`Host child exited: ${stderr}`);
    return JSON.parse(line.value);
  };
  const started = await next();
  const handle = {
    child,
    next,
    stderr: () => stderr,
    endpoint: /** @type {string} */ (started.endpoint),
    exited,
    stop: async () => {
      child.stdin?.write('stop\n');
      expect(await next()).toEqual({ stopped: true });
      child.stdin?.end();
      await exited;
    },
  };
  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
  });
  return handle;
}

describeOnUnix('local store host', () => {
  test('serves reads with the exact semantics of a direct read-only open', async () => {
    const storePath = join(createRoot(), 'control');
    const host = await startHostChild(storePath);
    const remote = await createControlDBClient('lmdb', {
      path: storePath,
      readOnly: true,
    });
    expect(isLocalStoreHostClient(remote)).toBe(true);
    const read = async (/** @type {any} */ db) => ({
      item: await db.get({
        tableName: 'records',
        keyName: 'pk',
        keyValue: 'item',
        sortKeyName: 'sk',
        sortKeyValue: 's-a',
      }),
      missing: await db.get({
        tableName: 'records',
        keyName: 'pk',
        keyValue: 'item',
        sortKeyName: 'sk',
        sortKeyValue: 'zz',
      }),
      all: await db.query({
        tableName: 'records',
        consistentRead: true,
        keyConditions: [
          {
            keyType: 'PRIMARY',
            conditionType: 'EQUALS',
            propertyName: 'pk',
            propertyValue: 'item',
          },
        ],
      }),
      page: await db.queryPage({
        tableName: 'records',
        consistentRead: true,
        keyConditions: [
          {
            keyType: 'PRIMARY',
            conditionType: 'EQUALS',
            propertyName: 'pk',
            propertyValue: 'item',
          },
          {
            keyType: 'SORT',
            conditionType: 'BEGINS_WITH',
            propertyName: 'sk',
            propertyValue: 's-',
          },
        ],
        limit: 2,
        startAfter: 's-a',
      }),
      absentTable: await db
        .get({
          tableName: 'absent',
          keyName: 'pk',
          keyValue: 'x',
        })
        .then(
          () => 'resolved',
          (/** @type {any} */ error) => ({
            name: error.name,
            code: error.code,
            message: error.message,
          }),
        ),
      put: await db
        .put({
          tableName: 'records',
          keyName: 'pk',
          record: { pk: 'nope' },
        })
        .then(
          () => 'resolved',
          (/** @type {any} */ error) => error.message,
        ),
    });
    const hosted = await read(remote);
    await remote.close();
    await host.stop();

    expect(await findLocalStoreHost({ storePath })).toBeUndefined();
    const direct = await createControlDBClient('lmdb', {
      path: storePath,
      readOnly: true,
    });
    expect(isLocalStoreHostClient(direct)).toBe(false);
    try {
      expect(hosted).toEqual(await read(direct));
    } finally {
      await direct.close();
    }
    expect(hosted.absentTable).toMatchObject({
      code: 'WHARFIE_READ_ONLY_STORE_NOT_FOUND',
    });
    expect(hosted.put).toBe('LMDB client is read-only.');
  }, 30_000);

  test('refuses a writable ledger open while another process hosts the store', async () => {
    const root = createRoot();
    const controlPath = join(root, 'control');
    await startHostChild(controlPath);
    const payloadPath = join(root, 'payloads');
    await expect(
      withExecutionLedger(async () => 'opened', {
        configuration: {
          adapterName: 'lmdb',
          controlPath,
          tableName: 'records',
          payloadPath,
          payloadStoreId: resolveExecutionPayloadStoreId(payloadPath),
          sessionPath: join(root, 'sessions'),
        },
      }),
    ).rejects.toBeInstanceOf(LocalStoreHostedError);
  }, 30_000);

  test('a bound host answers unavailable before serving any store reads', async () => {
    const storePath = join(createRoot(), 'control');
    const host = await acquireLocalStoreHost({ storePath });
    if (!host) throw new Error('Expected a bound local store host.');
    cleanups.push(host.release);
    // Hold the host before serve() instead of racing startup in a child.
    await expect(
      rejectedOpen(host.endpoint, 1, realpathSync(storePath)),
    ).resolves.toEqual({ version: 1, kind: 'unavailable' });
  });

  test('waits for a host that has not started serving and fails closed after its timeout', async () => {
    const storePath = join(createRoot(), 'control');
    await startHostChild(storePath, 1_500);
    await expect(
      connectLocalStoreHost({ storePath, timeoutMs: 200 }),
    ).rejects.toBeInstanceOf(LocalStoreHostReadError);
    const client = await connectLocalStoreHost({ storePath, timeoutMs: 5_000 });
    expect(isLocalStoreHostClient(client)).toBe(true);
    await client?.close();
  }, 30_000);

  test('drops malformed and oversized frames without disturbing other clients', async () => {
    const storePath = join(createRoot(), 'control');
    const host = await startHostChild(storePath);
    for (const payload of [
      Buffer.from([0, 0, 0, 3, 0x7b, 0x7b, 0x7b]),
      Buffer.from([0xff, 0xff, 0xff, 0xff]),
      Buffer.concat([
        Buffer.from([0, 0, 0, 40]),
        Buffer.from(
          JSON.stringify({ version: 1, kind: 'open', storeRoot: '/x' }).padEnd(
            40,
          ),
        ),
      ]),
    ]) {
      const socket = net.createConnection(host.endpoint);
      socket.write(payload);
      await new Promise((resolve) => socket.once('close', resolve));
    }
    const client = await connectLocalStoreHost({ storePath });
    expect(
      await client?.get({
        tableName: 'records',
        keyName: 'pk',
        keyValue: 'item',
        sortKeyName: 'sk',
        sortKeyValue: 's-b',
      }),
    ).toEqual({ pk: 'item', sk: 's-b', n: 98 });
    await client?.close();
  }, 30_000);

  test('writes through the host only on a connection that asked for writes', async () => {
    const storePath = join(createRoot(), 'control');
    const host = await startHostChild(storePath);
    const record = { pk: 'written', sk: 'through-host', n: 7 };

    const reader = await connectLocalStoreHost({ storePath });
    await expect(
      reader?.put({
        tableName: 'records',
        keyName: 'pk',
        sortKeyName: 'sk',
        record,
      }),
    ).rejects.toThrow('LMDB client is read-only.');
    await reader?.close();

    // The server enforces it too: a read-only connection that sends a write
    // is dropped rather than served.
    const socket = net.createConnection(host.endpoint);
    /** @param {Record<string, any>} message */
    const send = (message) => {
      const body = Buffer.from(JSON.stringify(message));
      const header = Buffer.alloc(4);
      header.writeUInt32BE(body.byteLength, 0);
      socket.write(Buffer.concat([header, body]));
    };
    send({ version: 1, kind: 'open', storeRoot: realpathSync(storePath) });
    await once(socket, 'data');
    send({
      version: 1,
      kind: 'call',
      id: 1,
      method: 'put',
      params: {
        tableName: 'records',
        keyName: 'pk',
        sortKeyName: 'sk',
        record,
      },
    });
    await Promise.race([
      once(socket, 'close'),
      new Promise((_resolve, reject) =>
        setTimeout(
          () =>
            reject(
              new Error('The host served a write on a read-only connection.'),
            ),
          5_000,
        ).unref(),
      ),
    ]);
    socket.destroy();

    const writer = await connectLocalStoreHost({ storePath, writable: true });
    expect(isLocalStoreHostClient(writer)).toBe(true);
    await writer?.put({
      tableName: 'records',
      keyName: 'pk',
      sortKeyName: 'sk',
      record,
    });
    await writer?.close();
    await host.stop();

    // The host wrote it into its own environment, which is now closed.
    const direct = await createControlDBClient('lmdb', {
      path: storePath,
      readOnly: true,
    });
    expect(isLocalStoreHostClient(direct)).toBe(false);
    expect(
      await direct.get({
        tableName: 'records',
        keyName: 'pk',
        keyValue: 'written',
        sortKeyName: 'sk',
        sortKeyValue: 'through-host',
      }),
    ).toEqual(record);
    await direct.close();
  }, 30_000);

  test('bounds one read across its reroutes by a total deadline', async () => {
    const storePath = join(createRoot(), 'control');
    const host = await startHostChild(storePath);
    // A hung replacement must not hold close() past the reader's deadline.
    const late = gate();
    const close = jest.fn(async () => undefined);
    const reopen = jest.fn(async () => {
      await late.promise;
      return /** @type {any} */ ({ close });
    });
    const client = await connectLocalStoreHost({
      storePath,
      readDeadlineMs: 1_000,
      reopen,
    });
    const read = async () =>
      await client?.get({
        tableName: 'records',
        keyName: 'pk',
        keyValue: 'item',
        sortKeyName: 'sk',
        sortKeyValue: 's-a',
      });
    expect(await read()).toMatchObject({ pk: 'item', sk: 's-a' });
    await host.stop();
    const started = Date.now();
    await expect(read()).rejects.toMatchObject({
      name: 'LocalStoreHostReadError',
      timedOut: true,
      message: expect.stringContaining('did not complete within 1000ms'),
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(reopen).toHaveBeenCalledTimes(1);
    await client?.close();
    late.release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(close).toHaveBeenCalledTimes(1);
  }, 15_000);

  test('rejects read parameters that are not plain JSON before sending them', async () => {
    const storePath = join(createRoot(), 'control');
    await startHostChild(storePath);
    const client = await connectLocalStoreHost({ storePath });
    for (const notJson of [new Date(0), Buffer.from('s-a'), Number.NaN]) {
      await expect(
        client?.get({
          tableName: 'records',
          keyName: 'pk',
          keyValue: 'item',
          sortKeyName: 'sk',
          sortKeyValue: /** @type {any} */ (notJson),
        }),
      ).rejects.toThrow(/is not plain JSON/);
    }
    await client?.close();
  }, 15_000);

  test('reassembles requests that arrive one byte at a time', async () => {
    const storePath = join(createRoot(), 'control');
    const host = await startHostChild(storePath);
    const socket = net.createConnection(host.endpoint);
    await once(socket, 'connect');
    /** @param {Record<string, any>} message */
    const dribble = async (message) => {
      const body = Buffer.from(JSON.stringify(message));
      const header = Buffer.alloc(4);
      header.writeUInt32BE(body.byteLength, 0);
      for (const byte of Buffer.concat([header, body])) {
        socket.write(Buffer.from([byte]));
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    /** @type {Buffer[]} */
    const received = [];
    socket.on('data', (chunk) => received.push(chunk));
    /** @param {number} count */
    const replies = async (count) => {
      const deadline = Date.now() + 5_000;
      for (;;) {
        const bytes = Buffer.concat(received);
        /** @type {Record<string, any>[]} */
        const messages = [];
        let offset = 0;
        while (offset + 4 <= bytes.length) {
          const length = bytes.readUInt32BE(offset);
          if (offset + 4 + length > bytes.length) break;
          messages.push(
            v8.deserialize(bytes.subarray(offset + 4, offset + 4 + length)),
          );
          offset += 4 + length;
        }
        if (messages.length >= count) return messages;
        if (Date.now() > deadline || socket.destroyed) {
          throw new Error(
            'The host did not answer a request sent byte by byte.',
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    await dribble({
      version: 1,
      kind: 'open',
      storeRoot: realpathSync(storePath),
    });
    expect((await replies(1))[0]).toMatchObject({ kind: 'opened' });
    await dribble({
      version: 1,
      kind: 'call',
      id: 1,
      method: 'get',
      params: {
        tableName: 'records',
        keyName: 'pk',
        keyValue: 'item',
        sortKeyName: 'sk',
        sortKeyValue: 's-b',
      },
    });
    expect((await replies(2))[1]).toMatchObject({
      kind: 'result',
      id: 1,
      value: { pk: 'item', sk: 's-b', n: 98 },
    });
    socket.destroy();
    // The host is still alive and serving others.
    expect(host.child.exitCode).toBeNull();
    const client = await connectLocalStoreHost({ storePath });
    expect(isLocalStoreHostClient(client)).toBe(true);
    await client?.close();
  }, 30_000);

  /**
   * @param {string} storePath
   * @param {(request: Record<string, any>, reply: (response: Record<string, any>) => void, socket: net.Socket) => void} handle
   */
  async function serveTestTransport(storePath, handle) {
    const real = await startHostChild(storePath);
    const endpoint = real.endpoint;
    await real.stop();
    /** @type {Set<import('node:net').Socket>} */
    const accepted = new Set();
    const server = net.createServer((socket) => {
      accepted.add(socket);
      socket.on('close', () => accepted.delete(socket));
      /** @param {Record<string, any>} response */
      const reply = (response) => {
        const body = v8.serialize({ version: 1, ...response });
        const header = Buffer.alloc(4);
        header.writeUInt32BE(body.byteLength, 0);
        socket.write(Buffer.concat([header, body]));
      };
      let buffered = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buffered = Buffer.concat([buffered, chunk]);
        while (buffered.length >= 4) {
          const length = buffered.readUInt32BE(0);
          if (buffered.length < 4 + length) return;
          const request = JSON.parse(
            buffered.subarray(4, 4 + length).toString('utf8'),
          );
          buffered = buffered.subarray(4 + length);
          handle(request, reply, socket);
        }
      });
    });
    await new Promise((resolve) =>
      server.listen(endpoint, () => resolve(undefined)),
    );
    cleanups.push(async () => {
      for (const socket of accepted) socket.destroy();
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    });
  }

  test('a control reader has three reroutes total across replacement sockets; writes are never replayed', async () => {
    const storePath = join(createRoot(), 'control');
    /** @type {string[]} */
    const calls = [];
    await serveTestTransport(storePath, (request, reply, socket) => {
      if (request.kind === 'open') {
        reply({ kind: 'opened', processId: 4242, writable: request.writable });
      } else {
        calls.push(request.method);
        if (calls.length <= 5) socket.destroy();
        else reply({ kind: 'result', id: request.id, value: { sk: 's-a' } });
      }
    });
    const reader = await createControlDBClient('lmdb', {
      path: storePath,
      readOnly: true,
    });
    try {
      await expect(reader.get(recordKey('s-a'))).rejects.toBeInstanceOf(
        LocalStoreHostReadError,
      );
      expect(calls).toEqual(['get', 'get', 'get', 'get']);
    } finally {
      await reader.close();
    }
    const writer = await createControlDBClient('lmdb', {
      path: storePath,
      routeWrites: true,
    });
    try {
      await expect(
        writer.put({
          tableName: 'records',
          keyName: 'pk',
          record: { pk: 'item' },
        }),
      ).rejects.toThrow(/may or may not have been applied/);
      expect(calls.slice(4)).toEqual(['put']);
    } finally {
      await writer.close();
    }
  }, 15_000);

  test('a replacement handshake can serve a later waiter without dispatching the expired control read', async () => {
    const storePath = join(createRoot(), 'control');
    const opening = gate();
    const release = gate();
    let time = Date.now();
    const start = time;
    let opens = 0;
    /** @type {string[]} */
    const calls = [];
    await serveTestTransport(storePath, (request, reply, socket) => {
      if (request.kind === 'open') {
        opens += 1;
        const answer = () => reply({ kind: 'opened', processId: 4242 });
        if (opens === 2) time = start + 15_000;
        if (opens === 3) {
          opening.release();
          release.promise.then(answer);
        } else answer();
      } else {
        calls.push(request.params.sortKeyValue);
        if (opens < 3) socket.destroy();
        else
          reply({
            kind: 'result',
            id: request.id,
            value: { sk: request.params.sortKeyValue },
          });
      }
    });
    const reader = await createControlDBClient('lmdb', {
      path: storePath,
      readOnly: true,
    });
    const now = jest.spyOn(Date, 'now').mockImplementation(() => time);
    try {
      const first = reader.get(recordKey('s-a'));
      await opening.promise;
      const second = reader.get(recordKey('s-b'));
      time = start + 35_000;
      release.release();
      const results = await Promise.allSettled([first, second]);
      expect(calls).toEqual(['s-a', 's-a', 's-b']);
      expect(results).toMatchObject([
        { status: 'rejected', reason: { timedOut: true } },
        { status: 'fulfilled', value: { sk: 's-b' } },
      ]);
    } finally {
      now.mockRestore();
      release.release();
      await reader.close();
    }
  }, 15_000);

  function useTransportClock() {
    // Leave filesystem and socket I/O real; advance only the reader clocks.
    jest.useFakeTimers({
      doNotFake: [
        'nextTick',
        'setImmediate',
        'clearImmediate',
        'queueMicrotask',
      ],
    });
  }

  test.each(['initial', 'replacement'])(
    'expiry on the %s control socket only rejects that reader and consumes its late reply',
    async (route) => {
      const storePath = join(createRoot(), 'control');
      const started = gate();
      const disconnect = gate();
      const ready = gate();
      const release = gate();
      const bothSent = gate();
      const replacement = route === 'replacement';
      let opens = 0;
      /** @type {Array<() => void>} */
      const replies = [];
      await serveTestTransport(storePath, (request, reply, socket) => {
        if (request.kind === 'open') {
          opens += 1;
          const answer = () => reply({ kind: 'opened', processId: 4242 });
          if (opens === 2) {
            ready.release();
            release.promise.then(answer);
          } else answer();
          return;
        }
        started.release();
        if (replacement && opens === 1) {
          disconnect.promise.then(() => socket.destroy());
          return;
        }
        const answer = () =>
          reply({
            kind: 'result',
            id: request.id,
            value: { sk: request.params.sortKeyValue },
          });
        replies.push(answer);
        if (replies.length === 1) ready.release();
        if (replies.length === 2) bothSent.release();
        if (replies.length === 3) answer();
      });
      const reader = await createControlDBClient('lmdb', {
        path: storePath,
        readOnly: true,
      });
      useTransportClock();
      const read = (/** @type {string} */ sk) =>
        reader.get(recordKey(sk)).catch((error) => error);
      try {
        const first = read('s-a');
        await started.promise;
        await jest.advanceTimersByTimeAsync(28_000);
        disconnect.release();
        await ready.promise;
        const second = read('s-b');
        await jest.advanceTimersByTimeAsync(1_900);
        release.release();
        await bothSent.promise;
        await jest.advanceTimersByTimeAsync(100);
        await expect(first).resolves.toMatchObject({ timedOut: true });
        // Only the first read's budget has elapsed. Its response still has
        // a valid id on this serial connection, followed by the live result.
        replies[0]();
        replies[1]();
        await expect(second).resolves.toEqual({ sk: 's-b' });
        await expect(read('s-c')).resolves.toEqual({ sk: 's-c' });
        expect(opens).toBe(replacement ? 2 : 1);
        expect(replies).toHaveLength(3);
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        disconnect.release();
        release.release();
        await reader.close();
        jest.useRealTimers();
      }
    },
    15_000,
  );

  test('the transport timeout bounds a missing late reply without replaying a pending write', async () => {
    const storePath = join(createRoot(), 'control');
    const writing = gate();
    /** @type {string[]} */
    const methods = [];
    await serveTestTransport(storePath, (request, reply) => {
      if (request.kind === 'open') {
        reply({ kind: 'opened', processId: 4242, writable: true });
        return;
      }
      methods.push(request.method);
      if (request.method === 'put') writing.release();
    });
    const writer = await createControlDBClient('lmdb', {
      path: storePath,
      routeWrites: true,
    });
    useTransportClock();
    try {
      const read = writer.get(recordKey('s-a')).catch((error) => error);
      await jest.advanceTimersByTimeAsync(30_000);
      await expect(read).resolves.toMatchObject({ timedOut: true });
      const write = writer
        .put({ tableName: 'records', keyName: 'pk', record: { pk: 'item' } })
        .catch((error) => error);
      await writing.promise;
      // The original call never answered. At 60s its transport timeout
      // closes the socket, leaving the later mutation's outcome unknown.
      await jest.advanceTimersByTimeAsync(30_000);
      await expect(write).resolves.toMatchObject({
        message: expect.stringContaining('may or may not have been applied'),
      });
      expect(methods).toEqual(['get', 'put']);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      await writer.close();
      jest.useRealTimers();
    }
  }, 15_000);

  test('close drains a second control reopen on the original deadline even if the handshake stalls', async () => {
    const storePath = join(createRoot(), 'control');
    const stalled = gate();
    const disconnected = gate();
    const release = gate();
    const start = Date.now();
    let time = start;
    let opens = 0;
    await serveTestTransport(storePath, (request, reply, socket) => {
      if (request.kind !== 'open') return socket.destroy();
      opens += 1;
      if (opens === 2) time = start + 29_750;
      if (opens < 3) return reply({ kind: 'opened', processId: 4242 });
      socket.once('close', disconnected.release);
      stalled.release();
      // Answer only after the caller has drained the read and closed.
      release.promise.then(() => reply({ kind: 'opened', processId: 4242 }));
    });
    const reader = await createControlDBClient('lmdb', {
      path: storePath,
      readOnly: true,
    });
    const now = jest.spyOn(Date, 'now').mockImplementation(() => time);
    try {
      const read = reader.get(recordKey('s-a'));
      await stalled.promise;
      await Promise.all([
        expect(read).rejects.toMatchObject({ timedOut: true }),
        reader.close(),
      ]);
      expect(opens).toBe(3);
      release.release();
      await disconnected.promise;
    } finally {
      now.mockRestore();
      release.release();
      await reader.close();
    }
  }, 8_000);

  test('refuses to write through a host from before writable connections, without sending the write', async () => {
    const storePath = join(createRoot(), 'control');
    // A #181-era host: it ignores `writable` and opens a read-only facade.
    /** @type {Record<string, any>[]} */
    const received = [];
    await serveTestTransport(storePath, (request, reply, socket) => {
      received.push(request);
      if (request.kind === 'open') reply({ kind: 'opened', processId: 4242 });
      else socket.destroy();
    });
    await expect(
      connectLocalStoreHost({ storePath, writable: true }),
    ).rejects.toMatchObject({
      name: 'LocalStoreHostedError',
      message: expect.stringContaining(
        'older Wharfie that does not accept writes',
      ),
    });
    expect(received.map((request) => request.kind)).toEqual(['open']);
    expect(received[0].writable).toBe(true);
  }, 30_000);

  test('refuses a write over the request limit as not applied, and keeps the connection', async () => {
    const storePath = join(createRoot(), 'control');
    await startHostChild(storePath);
    const writer = await connectLocalStoreHost({ storePath, writable: true });
    await expect(
      writer?.put({
        tableName: 'records',
        keyName: 'pk',
        sortKeyName: 'sk',
        record: { pk: 'big', sk: 'one', blob: 'x'.repeat(2 * 1024 * 1024) },
      }),
    ).rejects.toThrow(/was not sent and nothing was applied/);
    // Nothing went over the connection, so it is still usable.
    await writer?.put({
      tableName: 'records',
      keyName: 'pk',
      sortKeyName: 'sk',
      record: { pk: 'small', sk: 'one' },
    });
    expect(
      await writer?.get({
        tableName: 'records',
        keyName: 'pk',
        keyValue: 'big',
        sortKeyName: 'sk',
        sortKeyValue: 'one',
      }),
    ).toBeUndefined();
    await writer?.close();
  }, 30_000);

  test('reroutes a read whose host stops mid-operation instead of failing the command', async () => {
    const storePath = join(createRoot(), 'control');
    const first = await startHostChild(storePath);
    const client = await createControlDBClient('lmdb', {
      path: storePath,
      readOnly: true,
    });
    expect(isLocalStoreHostClient(client)).toBe(true);
    const read = async () =>
      await client.get({
        tableName: 'records',
        keyName: 'pk',
        keyValue: 'item',
        sortKeyName: 'sk',
        sortKeyValue: 's-c',
      });
    expect(await read()).toEqual({ pk: 'item', sk: 's-c', n: 99 });

    // A restarted host serves the next read through the same client.
    await first.stop();
    const second = await startHostChild(storePath);
    expect(await read()).toEqual({ pk: 'item', sk: 's-c', n: 99 });

    // With no host left, the read opens the store directly.
    await second.stop();
    expect(await findLocalStoreHost({ storePath })).toBeUndefined();
    expect(await read()).toEqual({ pk: 'item', sk: 's-c', n: 99 });
    await client.close();
  }, 30_000);

  test('parallel readers share the native replacement and release the writer lock', async () => {
    const storePath = join(createRoot(), 'control');
    const host = await startHostChild(storePath);
    const client = await createControlDBClient('lmdb', {
      path: storePath,
      readOnly: true,
    });
    expect(isLocalStoreHostClient(client)).toBe(true);
    await host.stop();
    try {
      const records = await Promise.all([
        client.get(recordKey('s-b')),
        client.get(recordKey('s-c')),
      ]);
      expect(records.map((record) => record?.sk)).toEqual(['s-b', 's-c']);
    } finally {
      await client.close();
    }
    const writer = await createControlDBClient('lmdb', {
      path: storePath,
      lockWaitMs: 500,
    });
    await writer.close();
  }, 30_000);

  test('close drains a shared reopen once, without dispatching a late read or retrying a write', async () => {
    const storePath = join(createRoot(), 'control');
    const host = await startHostChild(storePath);
    const entered = gate();
    const release = gate();
    const replacement = {
      get: jest.fn(),
      put: jest.fn(),
      close: jest.fn(async () => undefined),
    };
    const reopen = jest.fn(async () => {
      entered.release();
      await release.promise;
      return /** @type {any} */ (replacement);
    });
    const client = await connectLocalStoreHost({
      storePath,
      writable: true,
      reopen,
    });
    if (!client) throw new Error('Expected hosted client.');
    await host.stop();
    const reads = Promise.allSettled([
      client.get(recordKey('s-a')),
      client.get(recordKey('s-b')),
    ]);
    await entered.promise;
    const write = client.put({
      tableName: 'records',
      keyName: 'pk',
      sortKeyName: 'sk',
      record: { pk: 'item', sk: 's-a' },
    });
    await expect(write).rejects.toThrow(/may or may not have been applied/);
    const done = jest.fn();
    const closes = [client.close().then(done), client.close().then(done)];
    await new Promise((resolve) => setImmediate(resolve));
    expect(done).not.toHaveBeenCalled();
    release.release();
    await Promise.all(closes);
    expect(await reads).toMatchObject([
      { status: 'rejected' },
      { status: 'rejected' },
    ]);
    expect(reopen).toHaveBeenCalledTimes(1);
    expect(replacement.close).toHaveBeenCalledTimes(1);
    expect(replacement.get).not.toHaveBeenCalled();
    expect(replacement.put).not.toHaveBeenCalled();
    await expect(client.get(recordKey('s-a'))).rejects.toThrow(/closed/);
  }, 15_000);

  test('a waiter skips synchronously lost replacements without spending its own retries', async () => {
    const storePath = join(createRoot(), 'control');
    const host = await startHostChild(storePath);
    const lost = [1, 2, 3].map((n) => ({
      get: jest.fn(() => {
        throw new LocalStoreHostReadError(`lost replacement ${n}`);
      }),
      close: jest.fn(async () => undefined),
    }));
    const live = {
      get: jest.fn(async (/** @type {ReturnType<typeof recordKey>} */ key) => ({
        sk: key.sortKeyValue,
      })),
      close: jest.fn(async () => undefined),
    };
    const routes = [...lost, live];
    const reopen = jest.fn(async () => /** @type {any} */ (routes.shift()));
    const client = await connectLocalStoreHost({ storePath, reopen });
    if (!client) throw new Error('Expected hosted client.');
    await host.stop();
    try {
      // The first reader spends its three reroutes. The second only observes
      // those rotations while waiting, so it can still open the live route.
      const results = await Promise.allSettled([
        client.get(recordKey('s-a')),
        client.get(recordKey('s-b')),
      ]);
      expect(results).toMatchObject([
        { status: 'rejected', reason: { message: 'lost replacement 3' } },
        { status: 'fulfilled', value: { sk: 's-b' } },
      ]);
      expect(reopen).toHaveBeenCalledTimes(4);
      expect(live.get).toHaveBeenCalledWith(recordKey('s-b'));
    } finally {
      await client.close();
    }
    for (const route of [...lost, live])
      expect(route.close).toHaveBeenCalledTimes(1);
  }, 15_000);

  test('a disconnect observed at the read deadline never starts a reopen', async () => {
    const storePath = join(createRoot(), 'control');
    const host = await startHostChild(storePath);
    const reopen = jest.fn(async () => {
      throw new Error('Unexpected reopen');
    });
    const client = await connectLocalStoreHost({
      storePath,
      reopen,
      readDeadlineMs: 1000,
    });
    if (!client) throw new Error('Expected hosted client.');
    await host.stop();
    const now = jest.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      const read = client.get(recordKey('s-a'));
      now.mockReturnValue(2000);
      await expect(read).rejects.toMatchObject({ timedOut: true });
      expect(reopen).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
      await client.close();
    }
  }, 15_000);

  test.each([false, true])(
    'after a slow close, reopen only for a later live waiter (joined: %s)',
    async (joined) => {
      const storePath = join(createRoot(), 'control');
      const host = await startHostChild(storePath);
      const retiring = gate();
      const release = gate();
      const lost = {
        get: async () => {
          throw new LocalStoreHostReadError('lost replacement');
        },
        close: async () => {
          retiring.release();
          await release.promise;
        },
      };
      const live = {
        get: jest.fn(async () => ({ sk: 's-b' })),
        close: jest.fn(async () => undefined),
      };
      const reopen = jest
        .fn(async () => /** @type {any} */ (live))
        .mockResolvedValueOnce(lost);
      const client = await connectLocalStoreHost({
        storePath,
        reopen,
        readDeadlineMs: 1000,
      });
      if (!client) throw new Error('Expected hosted client.');
      await host.stop();
      const now = jest.spyOn(Date, 'now').mockReturnValue(1000);
      try {
        const first = client.get(recordKey('s-a'));
        await retiring.promise;
        now.mockReturnValue(1500);
        const second = joined ? client.get(recordKey('s-b')) : undefined;
        now.mockReturnValue(2000);
        release.release();
        await expect(first).rejects.toMatchObject({ timedOut: true });
        if (second) await expect(second).resolves.toEqual({ sk: 's-b' });
        expect(reopen).toHaveBeenCalledTimes(joined ? 2 : 1);
        expect(live.get).toHaveBeenCalledTimes(joined ? 1 : 0);
      } finally {
        now.mockRestore();
        release.release();
        await client.close();
      }
    },
    15_000,
  );

  test('a failed close of the lost route rejects the read before another open', async () => {
    const storePath = join(createRoot(), 'control');
    const host = await startHostChild(storePath);
    const failure = new Error('Cannot release the lost route');
    const route = {
      get: async () => {
        throw new LocalStoreHostReadError('lost replacement');
      },
      close: async () => {
        throw failure;
      },
    };
    const reopen = jest.fn(async () => /** @type {any} */ (route));
    const client = await connectLocalStoreHost({ storePath, reopen });
    if (!client) throw new Error('Expected hosted client.');
    await host.stop();
    try {
      await expect(client.get(recordKey('s-a'))).rejects.toBe(failure);
      expect(reopen).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
    }
  }, 15_000);

  test('a stale read failure cannot retire the newer socket', async () => {
    const storePath = join(createRoot(), 'control');
    const host = await startHostChild(storePath);
    const late = gate();
    const arrived = gate();
    const previous = {
      get: jest.fn(async () => {
        arrived.release();
        await late.promise;
        throw new LocalStoreHostReadError('same lost host');
      }),
      close: jest.fn(async () => undefined),
    };
    const replacement = {
      get: jest.fn(async () => ({ found: true })),
      close: jest.fn(async () => undefined),
    };
    const reopen = jest
      .fn(async () => /** @type {any} */ (replacement))
      .mockResolvedValueOnce(previous);
    const client = await connectLocalStoreHost({ storePath, reopen });
    if (!client) throw new Error('Expected hosted client.');
    await host.stop();
    const first = client.get(recordKey('s-a'));
    await arrived.promise;
    previous.get.mockRejectedValueOnce(
      new LocalStoreHostReadError('lost host'),
    );
    await expect(client.get(recordKey('s-b'))).resolves.toEqual({
      found: true,
    });
    late.release();
    await expect(first).resolves.toEqual({ found: true });
    expect(reopen).toHaveBeenCalledTimes(2);
    expect(previous.close).toHaveBeenCalledTimes(1);
    expect(replacement.close).not.toHaveBeenCalled();
    await client.close();
    expect(replacement.close).toHaveBeenCalledTimes(1);
  }, 15_000);

  test('a long read yields to a waiting replacement after its own host is lost', async () => {
    const storePath = join(createRoot(), 'control');
    const lost = await startHostChild(storePath);
    const reader = await createControlDBClient('lmdb', {
      path: storePath,
      readOnly: true,
    });
    cleanups.push(async () => await reader.close?.());
    const read = async () =>
      await reader.get({
        tableName: 'records',
        keyName: 'pk',
        keyValue: 'item',
        sortKeyName: 'sk',
        sortKeyValue: 's-b',
      });
    // A read through the live host holds no lock, so it never yields to it.
    expect(isLocalStoreHostClient(reader)).toBe(true);
    await yieldToLocalStoreHost({ storePath });

    lost.child.kill('SIGKILL');
    await lost.exited;
    // The same client now holds the store natively. A dead host is no reason
    // to stop, but a replacement waiting for that lock is.
    expect(await read()).toMatchObject({ sk: 's-b' });
    await yieldToLocalStoreHost({ storePath });
    const starting = startHostChild(storePath);
    cleanups.push(async () => {
      await reader.close?.();
      await starting;
    });
    const deadline = Date.now() + 5_000;
    while ((await findLocalStoreHost({ storePath })) === undefined) {
      if (Date.now() >= deadline) throw new Error('Replacement did not bind.');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await expect(yieldToLocalStoreHost({ storePath })).rejects.toMatchObject({
      code: 'local-store-hosted',
    });
    await reader.close?.();
    const replacement = await starting;
    expect(replacement.endpoint).toEqual(expect.any(String));
    await replacement.stop();
  }, 20_000);

  // A host that is alive but not answering (paused in a debugger, SIGSTOP,
  // blocked event loop) still has its socket bound, so the kernel accepts a
  // connection that nobody reads. Every request to it must time out.
  // The packaged SEA verifier held a hosting `activity run` at a debugger
  // breakpoint and then read the store, which routed to that same paused
  // process: a cycle that hung CI until the job was cancelled.
  test('bounds a read that routes to a host its own caller holds paused in the debugger', async () => {
    const storePath = join(createRoot(), 'control');
    const host = await startHostChild(storePath, 0, ['--inspect=127.0.0.1:0']);
    const url = /ws:\/\/\S+/.exec(host.stderr())?.[0];
    expect(url).toBeDefined();
    const debuggerSocket = new globalThis.WebSocket(
      /** @type {string} */ (url),
    );
    await new Promise((resolve) =>
      debuggerSocket.addEventListener('open', resolve, { once: true }),
    );
    cleanups.push(async () => debuggerSocket.close());
    const paused = new Promise((resolve) =>
      debuggerSocket.addEventListener('message', (event) => {
        if (JSON.parse(String(event.data)).method === 'Debugger.paused') {
          resolve(undefined);
        }
      }),
    );
    debuggerSocket.send(JSON.stringify({ id: 1, method: 'Debugger.enable' }));
    // An idle process might not enter JS again until a read has already
    // completed. Stop in an explicit evaluation and wait for confirmation.
    debuggerSocket.send(
      JSON.stringify({
        id: 2,
        method: 'Runtime.evaluate',
        params: { expression: 'debugger;' },
      }),
    );
    await paused;

    const started = Date.now();
    const read = connectLocalStoreHost({ storePath, responseTimeoutMs: 500 });
    await expect(read).rejects.toMatchObject({
      name: 'LocalStoreHostReadError',
      timedOut: true,
      message: expect.stringMatching(/may be paused or stuck/),
    });
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 15_000);

  test('never falls back to a direct writable mutation while another process hosts the store', async () => {
    const root = createRoot();
    const controlPath = join(root, 'control');
    // A live host whose store has no resident owner: as during a resident's
    // startup before it claims ownership, or a host that never will.
    await startHostChild(controlPath);
    const payloadPath = join(root, 'payloads');
    /** @type {any} */
    const mutateDirect = jest.fn(async () => ({ applied: true }));
    const error = await routeLocalResidentMutation({
      appId: 'hosted-app',
      requestId: 'wlm_hosted-request',
      command: 'execution-ledger-submit',
      request: {},
      configuration: {
        adapterName: 'lmdb',
        controlPath,
        tableName: 'records',
        payloadPath,
        payloadStoreId: resolveExecutionPayloadStoreId(payloadPath),
        sessionPath: join(root, 'sessions'),
      },
      mutateDirect,
      failureMessage: 'Hosted mutation was not delivered.',
    }).then(
      () => undefined,
      (/** @type {any} */ caught) => caught,
    );
    expect(error).toBeInstanceOf(AggregateError);
    expect(error.message).toBe('Hosted mutation was not delivered.');
    expect(error.errors.at(-1)).toBeInstanceOf(LocalStoreHostedError);
    expect(error.errors.at(-1).message).toMatch(/did not accept the command/);
    expect(mutateDirect).not.toHaveBeenCalled();
  }, 40_000);

  /** @param {string} storePath @param {string} mode */
  async function startReader(storePath, mode) {
    const reader = spawn(process.execPath, [READER, storePath, mode], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    cleanups.push(async () => {
      if (reader.exitCode === null && reader.signalCode === null) {
        reader.kill('SIGKILL');
      }
    });
    const exited = once(reader, 'close');
    const lines = createInterface({
      input: /** @type {import('node:stream').Readable} */ (reader.stdout),
    })[Symbol.asyncIterator]();
    const nextLine = async () => String((await lines.next()).value);
    expect(JSON.parse(await nextLine())).toEqual({ ready: true });
    return { reader, nextLine, exited };
  }

  test('parallel reads through a replacement host leave no socket keeping the reader alive', async () => {
    const storePath = join(createRoot(), 'control');
    const host = await startHostChild(storePath);
    const { reader, nextLine, exited } = await startReader(
      storePath,
      'reroute',
    );
    await host.stop();
    const replacement = await startHostChild(storePath);
    reader.stdin?.write('parallel\n');
    expect(JSON.parse(await nextLine())).toEqual({ found: 2 });
    await expect(exited).resolves.toEqual([0, null]);
    await replacement.stop();
  }, 20_000);

  /**
   * @param {string} storePath
   * @param {'read'|'close'} step
   */
  async function readerAgainstFrozenHost(storePath, step) {
    const host = await startHostChild(storePath);
    const { reader, nextLine, exited } = await startReader(storePath, '500');
    process.kill(host.child.pid ?? 0, 'SIGSTOP');
    cleanups.push(async () => {
      process.kill(host.child.pid ?? 0, 'SIGCONT');
    });
    const started = Date.now();
    reader.stdin?.write(`${step}\n`);
    const outcome = step === 'read' ? JSON.parse(await nextLine()) : undefined;
    const [code, signal] = await exited;
    return { outcome, code, signal, elapsed: Date.now() - started };
  }

  test('a reader whose host freezes mid-session times out the read and exits by itself', async () => {
    const result = await readerAgainstFrozenHost(
      join(createRoot(), 'control'),
      'read',
    );
    expect(result.outcome).toEqual({
      read: 'LocalStoreHostReadError',
      timedOut: true,
    });
    expect(result).toMatchObject({ code: 0, signal: null });
    expect(result.elapsed).toBeLessThan(5_000);
  }, 20_000);

  test('a reader that closes its client against a frozen host exits by itself', async () => {
    const result = await readerAgainstFrozenHost(
      join(createRoot(), 'control'),
      'close',
    );
    expect(result).toMatchObject({ code: 0, signal: null });
    expect(result.elapsed).toBeLessThan(5_000);
  }, 20_000);

  test('a protocol mismatch fails at once with a specific error, in both directions', async () => {
    const storePath = join(createRoot(), 'control');
    const host = await startHostChild(storePath);

    // An older or newer client against this host.
    const answer = await rejectedOpen(host.endpoint, 2, '/elsewhere');
    expect(answer).toMatchObject({
      kind: 'error',
      error: { code: 'local-store-host-protocol' },
    });
    expect(answer.error.message).toMatch(
      /speaks local store host protocol 1, not 2/,
    );

    // This client against a host from another version, at the same endpoint.
    host.child.kill('SIGKILL');
    await host.exited;
    rmSync(host.endpoint, { force: true });
    /** @type {Set<import('node:net').Socket>} */
    const peers = new Set();
    const future = net.createServer((peer) => {
      peers.add(peer);
      const reply = v8.serialize({ version: 2, kind: 'opened', processId: 1 });
      const frame = Buffer.alloc(4);
      frame.writeUInt32BE(reply.byteLength, 0);
      peer.end(Buffer.concat([frame, reply]));
    });
    await new Promise((resolve) =>
      future.listen(host.endpoint, () => resolve(undefined)),
    );
    cleanups.push(async () => {
      for (const peer of peers) peer.destroy();
      await new Promise((resolve) => future.close(() => resolve(undefined)));
    });
    const started = Date.now();
    await expect(connectLocalStoreHost({ storePath })).rejects.toMatchObject({
      code: 'local-store-host-protocol',
    });
    expect(Date.now() - started).toBeLessThan(2_000);
  }, 20_000);

  test('returns a large partition through the host in linear time', async () => {
    const storePath = join(createRoot(), 'control');
    // 1,536 records of 32 KiB: a 48 MiB response, like one long run's
    // partition. Reassembling frames by concatenating on every chunk took
    // tens of seconds at this size.
    await startHostChild(storePath, 0, [], 1536);
    const client = await connectLocalStoreHost({ storePath });
    const started = Date.now();
    const items = await client?.query({
      tableName: 'records',
      consistentRead: true,
      keyConditions: [
        {
          keyType: 'PRIMARY',
          conditionType: 'EQUALS',
          propertyName: 'pk',
          propertyValue: 'bulk',
        },
      ],
    });
    const elapsed = Date.now() - started;
    await client?.close();
    expect(items).toHaveLength(1536);
    expect(elapsed).toBeLessThan(10_000);
  }, 60_000);

  test('times out the handshake with a host that has stopped answering', async () => {
    const storePath = join(createRoot(), 'control');
    const host = await startHostChild(storePath);
    process.kill(host.child.pid ?? 0, 'SIGSTOP');
    cleanups.push(async () => {
      process.kill(host.child.pid ?? 0, 'SIGCONT');
    });
    const started = Date.now();
    const error = await connectLocalStoreHost({
      storePath,
      responseTimeoutMs: 300,
    }).then(
      () => undefined,
      (/** @type {any} */ caught) => caught,
    );
    expect(error).toBeInstanceOf(LocalStoreHostReadError);
    expect(error.timedOut).toBe(true);
    expect(error.message).toMatch(
      /did not answer the read handshake within 300ms/,
    );
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 10_000);

  test('times out a read whose host stops answering mid-session without rerouting', async () => {
    const storePath = join(createRoot(), 'control');
    const host = await startHostChild(storePath);
    /** @type {any} */
    const reopen = jest.fn(async () => {
      throw new Error('A timed-out read must not be rerouted.');
    });
    const client = await connectLocalStoreHost({
      storePath,
      callTimeoutMs: 300,
      reopen,
    });
    const read = async () =>
      await client?.get({
        tableName: 'records',
        keyName: 'pk',
        keyValue: 'item',
        sortKeyName: 'sk',
        sortKeyValue: 's-d',
      });
    expect(await read()).toEqual({ pk: 'item', sk: 's-d', n: 100 });
    process.kill(host.child.pid ?? 0, 'SIGSTOP');
    cleanups.push(async () => {
      process.kill(host.child.pid ?? 0, 'SIGCONT');
    });
    await expect(read()).rejects.toMatchObject({
      name: 'LocalStoreHostReadError',
      timedOut: true,
    });
    expect(reopen).not.toHaveBeenCalled();
    await client?.close();
  }, 10_000);

  test('an operator command against a host that stopped answering exits on its own with a clear error', async () => {
    const root = createRoot();
    const controlPath = join(root, 'control');
    const host = await startHostChild(controlPath);
    process.kill(host.child.pid ?? 0, 'SIGSTOP');
    cleanups.push(async () => {
      process.kill(host.child.pid ?? 0, 'SIGCONT');
    });
    const started = Date.now();
    const result = spawnSync(
      process.execPath,
      [
        join(REPO_ROOT, 'bin', 'wharfie'),
        'ops',
        'inspect',
        '--run-id',
        'wlm_absent',
        '--json',
      ],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 40_000,
        env: {
          ...process.env,
          NODE_ENV: 'development',
          NO_COLOR: '1',
          WHARFIE_CONTROL_ADAPTER: 'lmdb',
          WHARFIE_CONTROL_PATH: controlPath,
          WHARFIE_EXECUTION_LEDGER_TABLE: 'records',
          WHARFIE_EXECUTION_PAYLOAD_PATH: join(root, 'payloads'),
          WHARFIE_LEDGER_SERVICE_SESSION_PATH: join(root, 'sessions'),
        },
      },
    );
    // Killed by spawnSync's own timeout would mean the command hung.
    expect(result.signal).toBeNull();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(
      /did not answer the read handshake within 10000ms; it may be paused or stuck/,
    );
    expect(Date.now() - started).toBeLessThan(30_000);
  }, 60_000);

  test.each(['probe', 'connect'])(
    'treats an endpoint removed between listing and %s as absent',
    async (operation) => {
      const storePath = join(createRoot(), 'control');
      const host = await startHostChild(storePath);
      host.child.kill('SIGKILL');
      await host.exited;
      cleanups.push(async () => rmSync(host.endpoint, { force: true }));

      // Another process cleans up the dead host after readdir. Let the real
      // socket report ENOENT instead of racing the cleanup against connect.
      const connect = net.createConnection;
      const probe = jest
        .spyOn(net, 'createConnection')
        .mockImplementationOnce((address) => {
          expect(address).toBe(host.endpoint);
          rmSync(host.endpoint);
          return connect(address);
        });
      try {
        const lookup =
          operation === 'probe' ? findLocalStoreHost : connectLocalStoreHost;
        expect(await lookup({ storePath })).toBeUndefined();
        expect(probe).toHaveBeenCalledTimes(1);
      } finally {
        probe.mockRestore();
      }
    },
    30_000,
  );

  test('never treats a refused endpoint as free while the process that bound it is alive', async () => {
    const root = createRoot();
    const storePath = join(root, 'control');
    const host = await startHostChild(storePath);
    host.child.kill('SIGKILL');
    await host.exited;
    // The same stale endpoint, but naming a live process (this one) that was
    // running before the endpoint was bound: the original holder is alive.
    const heldEndpoint = host.endpoint.replace(
      /-\d+-([0-9a-f]+\.sock)$/,
      `-${process.pid}-$1`,
    );
    renameSync(host.endpoint, heldEndpoint);
    const now = new Date();
    utimesSync(heldEndpoint, now, now);
    cleanups.push(async () => rmSync(heldEndpoint, { force: true }));

    expect(await findLocalStoreHost({ storePath })).toBe(heldEndpoint);
    await expect(
      connectLocalStoreHost({ storePath, timeoutMs: 300 }),
    ).rejects.toBeInstanceOf(LocalStoreHostReadError);
    const payloadPath = join(root, 'payloads');
    await expect(
      withExecutionLedger(async () => 'opened', {
        configuration: {
          adapterName: 'lmdb',
          controlPath: storePath,
          tableName: 'records',
          payloadPath,
          payloadStoreId: resolveExecutionPayloadStoreId(payloadPath),
          sessionPath: join(root, 'sessions'),
        },
      }),
    ).rejects.toBeInstanceOf(LocalStoreHostedError);

    // A pid that was reused after the endpoint was bound holds nothing.
    const longAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    utimesSync(heldEndpoint, longAgo, longAgo);
    expect(await findLocalStoreHost({ storePath })).toBeUndefined();
    expect(await connectLocalStoreHost({ storePath })).toBeUndefined();
  }, 30_000);

  // Los Angeles and Tokyo are on opposite sides of UTC, so a start time read
  // in the wrong zone fails one check or the other. On Linux the child runs
  // its own /proc lookup, then takes the macOS branch against the local ps.
  test.each(['America/Los_Angeles', 'Asia/Tokyo'])(
    'dates the process behind a refused endpoint with an empty PATH and a foreign locale in %s',
    async (timeZone) => {
      const storePath = join(createRoot(), 'control');
      const host = await startHostChild(storePath);
      host.child.kill('SIGKILL');
      await host.exited;
      const heldEndpoint = host.endpoint.replace(
        /-\d+-([0-9a-f]+\.sock)$/,
        `-${process.pid}-$1`,
      );
      renameSync(host.endpoint, heldEndpoint);
      cleanups.push(async () => rmSync(heldEndpoint, { force: true }));

      /**
       * @param {string} platform - Platform whose lookup runs in the child.
       * @param {string} [failure] - Statement that replaces the ps query.
       * @returns {string | null} - Endpoint still treated as held, if any.
       */
      const find = (platform, failure = '') => {
        const result = spawnSync(
          process.execPath,
          [
            '--input-type=module',
            '--eval',
            `import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const { findLocalStoreHost } = await import(process.argv[1]);
Object.defineProperty(process, 'platform', { value: process.argv[3] });
if (process.argv[4]) {
  childProcess.execFileSync = new Function(process.argv[4]);
  syncBuiltinESMExports();
}
const endpoint = await findLocalStoreHost({ storePath: process.argv[2] });
process.stdout.write(JSON.stringify(endpoint ?? null));`,
            new URL('../../src/storage/local-store-host.js', import.meta.url)
              .href,
            storePath,
            platform,
            failure,
          ],
          {
            cwd: REPO_ROOT,
            encoding: 'utf8',
            timeout: 10_000,
            env: {
              ...process.env,
              PATH: '',
              LC_ALL: 'de_DE.UTF-8',
              TZ: timeZone,
            },
          },
        );
        expect(result).toMatchObject({ status: 0, signal: null });
        return JSON.parse(result.stdout);
      };

      const platforms = [...new Set([process.platform, 'darwin'])];
      const now = new Date();
      utimesSync(heldEndpoint, now, now);
      for (const platform of platforms) {
        expect(find(platform)).toBe(heldEndpoint);
      }

      // Bound a minute before this process started, so its pid was reused.
      const earlier = new Date(Date.now() - process.uptime() * 1000 - 60_000);
      utimesSync(heldEndpoint, earlier, earlier);
      for (const platform of platforms) {
        expect(find(platform)).toBeNull();
      }
      // An unknown start time never releases the store.
      for (const failure of [
        "throw new Error('ps is unavailable');",
        "return '';",
        "return 'unknown';",
      ]) {
        expect(find('darwin', failure)).toBe(heldEndpoint);
      }
    },
    60_000,
  );

  test("answers a read from the resident's own child while the resident waits for it", async () => {
    const storePath = join(createRoot(), 'control');
    const host = await startHostChild(storePath);
    host.child.stdin?.write('child-read\n');
    const reported = await host.next();
    expect(reported.childExit).toBe(0);
    expect(JSON.parse(reported.childOutput)).toEqual({
      hosted: true,
      record: { pk: 'item', sk: 's-b', n: 98 },
    });
  }, 30_000);

  test('fails a read when its host dies and then treats the stale endpoint as absent', async () => {
    const storePath = join(createRoot(), 'control');
    const host = await startHostChild(storePath);
    const client = await connectLocalStoreHost({ storePath });
    host.child.kill('SIGKILL');
    await host.exited;
    await expect(
      client?.get({
        tableName: 'records',
        keyName: 'pk',
        keyValue: 'item',
        sortKeyName: 'sk',
        sortKeyValue: 's-a',
      }),
    ).rejects.toBeInstanceOf(LocalStoreHostReadError);
    expect(existsSync(host.endpoint)).toBe(true);
    expect(await connectLocalStoreHost({ storePath })).toBeUndefined();

    // A new host removes a dead host's endpoint only once it is old enough.
    const old = new Date(Date.now() - 60_000);
    utimesSync(host.endpoint, old, old);
    const next = await acquireLocalStoreHost({ storePath });
    try {
      expect(existsSync(host.endpoint)).toBe(false);
    } finally {
      await next?.release();
    }
    expect(existsSync(/** @type {string} */ (next?.endpoint))).toBe(false);
  }, 30_000);
});
