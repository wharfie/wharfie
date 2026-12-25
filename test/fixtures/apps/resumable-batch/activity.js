import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
// eslint-disable-next-line import/no-unresolved -- resolved through the package self-reference or isolated-fixture bridge.
import { createFileBatchStore, runResumableBatch } from '@wharfie/wharfie/app';

/**
 * @param {unknown} _input
 * @param {import('@wharfie/wharfie/app').ActivityRuntime} runtime
 */
export function advance(_input, runtime) {
  const root = process.env.BATCH_FIXTURE_ROOT;
  if (!root) throw new Error('Missing test directory.');
  const destination = join(root, 'receipt');
  return runResumableBatch({
    store: createFileBatchStore(root),
    queue: 'private-queue',
    signal: runtime.signal,
    maxItems: 2,
    totalBudgetMs: 5000,
    itemBudgetMs: 2000,
    next: ({ after }) =>
      after === null ? { key: 'private-key', workId: 'private-work' } : null,
    verify({ operationId, phase }) {
      if (!existsSync(destination)) {
        return phase === 'initial' ? 'safe-to-run' : 'unknown';
      }
      return readFileSync(destination, 'utf8') === operationId
        ? 'committed'
        : 'unknown';
    },
    perform({ operationId }) {
      appendFileSync(destination, operationId, { flush: true, mode: 0o600 });
      // Abrupt loss of the source child between the two durable writes.
      if (process.env.BATCH_FIXTURE_CRASH === 'yes') {
        process.kill(process.pid, 'SIGKILL');
      }
    },
  });
}
