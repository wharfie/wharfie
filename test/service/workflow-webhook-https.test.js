/* eslint-env jest */
import { expect, it, jest } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TLSSocket } from 'node:tls';
import { openWorkflowWebhookServer } from '../../../src/core/runtime/services/workflow-webhook-server.js';

it('arms the TLS deadline and flushes an admitted HTTPS receipt while closing the listener', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wharfie-hook-https-'));
  const cert = join(root, 'cert.pem');
  const key = join(root, 'key.pem');
  // Observe a normal, successful TLS handshake; no stalled connections or
  // wall-clock assertions are needed to verify the server-side deadline.
  const timeout = jest.spyOn(TLSSocket.prototype, 'setTimeout');
  /** @type {{close: () => Promise<void>} | undefined} */
  let listener;
  /** @type {Promise<void> | undefined} */
  let draining;
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
        '-keyout',
        key,
        '-out',
        cert,
      ],
      { stdio: 'ignore' },
    );
    const reservation = createServer().listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const { port } = /** @type {import('node:net').AddressInfo} */ (
      reservation.address()
    );
    await new Promise((resolve) => reservation.close(resolve));
    const token = 'x'.repeat(32);
    listener = await openWorkflowWebhookServer({
      env: {
        WHARFIE_WEBHOOK_PORT: String(port),
        WHARFIE_WEBHOOK_TOKEN_ALERTS: token,
        WHARFIE_WEBHOOK_TLS_CERT_FILE: cert,
        WHARFIE_WEBHOOK_TLS_KEY_FILE: key,
      },
      webhooks: { alerts: { workflow: 'investigate' } },
      start: async () => {
        // Admission has committed; shutdown begins before the 202 is written.
        draining = listener?.close();
        return { runId: 'committed-run' };
      },
    });
    const ca = await readFile(cert);
    const client = request({
      hostname: '127.0.0.1',
      port,
      path: '/hooks/alerts',
      method: 'POST',
      ca,
      agent: false,
      headers: {
        Authorization: `Bearer ${token}`,
        'Idempotency-Key': 'delivery-1',
        'Content-Type': 'application/json',
      },
    });
    const result = once(client, 'response');
    client.end('{}');
    const [response] = await result;
    let body = '';
    for await (const chunk of response) body += chunk;
    expect(response.statusCode).toBe(202);
    expect(JSON.parse(body)).toEqual({ runId: 'committed-run' });
    expect(
      timeout.mock.calls.some(
        ([ms], i) => ms === 5000 && timeout.mock.contexts[i] !== client.socket,
      ),
    ).toBe(true);
  } finally {
    timeout.mockRestore();
    try {
      await (draining ?? listener?.close());
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

it('admits a literal body only if parsing keeps its data', async () => {
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = /** @type {import('node:net').AddressInfo} */ (
    reservation.address()
  );
  await new Promise((resolve) => reservation.close(resolve));
  const token = 'x'.repeat(32);
  const start = jest.fn(async (/** @type {{input: any}} */ _request) => ({
    runId: 'admitted-run',
  }));
  const listener = await openWorkflowWebhookServer({
    env: {
      WHARFIE_WEBHOOK_PORT: String(port),
      WHARFIE_WEBHOOK_TOKEN_ORDERS: token,
    },
    webhooks: { orders: { workflow: 'fulfill', deliveryIdField: 'event_id' } },
    start,
  });
  /** @param {string} body - Exact request text. */
  const post = async (body) => {
    const response = await fetch(`http://127.0.0.1:${port}/hooks/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body,
    });
    await response.body?.cancel();
    return response.status;
  };
  /** @param {number} depth - Arrays inside the top-level object. */
  const nested = (depth) =>
    `{"event_id":"e","value":${'['.repeat(depth)}${']'.repeat(depth)}}`;
  try {
    for (const body of [
      '{"event_id":"e","orderId":9007199254740993}',
      '{"event_id":"e","orderId":-9007199254740993}',
      '{"event_id":"e","orders":[{"id":18446744073709551615}]}',
      '{"event_id":"e","amount":0.1234567890123456789}',
      '{"event_id":"e","amount":1e400}',
      '{"event_id":"e","amount":-0}',
      '{"event_id":"e","event_id":"f"}',
      '{"event_id":"e","\\u0065vent_id":"f"}',
      '{"event_id":"e","orderId":1,"orderId":1}',
      '{"event_id":"e","orders":[{"id":1,"id":2}]}',
      nested(65),
    ]) {
      expect({ body, status: await post(body) }).toEqual({ body, status: 400 });
    }
    expect(start).not.toHaveBeenCalled();

    const accepted = [
      '{"event_id":"e","orderId":9007199254740992}',
      '{"event_id":"e","orderId":"9007199254740993"}',
      '{"event_id":"e","amounts":[19.99,1.50,1e23,0.10000000000000001]}',
      '{"event_id":"e","orders":[{"id":1},{"id":1}]}',
      nested(64),
      '\ufeff{"event_id":"e"}',
    ];
    for (const body of accepted) {
      expect({ body, status: await post(body) }).toEqual({ body, status: 202 });
    }
    expect(start.mock.calls.map(([request]) => request.input)).toEqual([
      { event_id: 'e', orderId: 2 ** 53 },
      { event_id: 'e', orderId: '9007199254740993' },
      { event_id: 'e', amounts: [19.99, 1.5, 1e23, 0.1] },
      { event_id: 'e', orders: [{ id: 1 }, { id: 1 }] },
      JSON.parse(nested(64)),
      { event_id: 'e' },
    ]);
  } finally {
    await listener?.close();
  }
});
