/* eslint-env jest */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it } from '@jest/globals';

import createVanillaDB from '../../src/core/lib/db/adapters/vanilla.js';
import {
  createLedgerServiceId,
  createLedgerServiceLifecycle,
  createLedgerServiceOwnership,
  createLedgerServiceSessionId,
} from '../../src/core/lib/db/tables/ledger-service-lifecycle.js';
import {
  acquireLocalServiceSession,
  getLocalServiceSessionPrincipalId,
  getLocalServiceSessionScopeId,
} from '../../src/core/runtime/local-service-session.js';
import { sendResidentAdmissionChange } from '../../src/core/runtime/operator/local-admission-command.js';
import { createLocalOwnerCommandServer } from '../../src/core/runtime/operator/local-owner-command.js';

const appId = 'admission-command';
const artifactId = `waf1_${'A'.repeat(43)}`;
const revisionId = `wrv1_${'A'.repeat(43)}`;

it.each([
  [
    'predates admission changes',
    async () => ({ outcome: 'request-unavailable', delivery: 'not-delivered' }),
  ],
  [
    'rejects the requested change',
    async () => {
      throw new TypeError('Invalid local admission change.');
    },
  ],
])(
  'reports a definitive rejection from a resident that %s',
  async (_label, handleCommand) => {
    const root = mkdtempSync(join(tmpdir(), 'wlac-'));
    const db = createVanillaDB({ path: join(root, 'db') });
    const control = { db, tableName: 'admission-command' };
    const serviceId = createLedgerServiceId({ appId });
    const sessionId = createLedgerServiceSessionId();
    const session = await acquireLocalServiceSession({
      serviceId,
      sessionId,
      sessionRoot: join(root, 's'),
    });
    const { sessionRoot } = session;
    const server = await createLocalOwnerCommandServer({
      session,
      handleCommand,
    });
    try {
      await createLedgerServiceOwnership(control).claimOwnership({
        serviceId,
        appId,
        scopeId: getLocalServiceSessionScopeId({ sessionRoot }),
        principalId: getLocalServiceSessionPrincipalId(),
        sessionId,
        ownerKind: 'resident',
        expected: null,
      });
      const lifecycle = createLedgerServiceLifecycle(control);
      const started = await lifecycle.start({
        serviceId,
        appId,
        revisionId,
        artifactId,
        sessionId,
      });
      await lifecycle.markReady({
        serviceId,
        sessionId,
        generation: started.lifecycle.generation,
      });
      await expect(
        sendResidentAdmissionChange(
          control,
          sessionRoot,
          { action: 'pause', appId, revisionId, expectedVersion: 0 },
          artifactId,
        ),
      ).rejects.toMatchObject({ code: 'local-owner-command-rejected' });
    } finally {
      await server.close();
      await session.release();
      await db.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
