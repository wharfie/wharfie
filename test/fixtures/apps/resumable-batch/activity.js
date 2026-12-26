import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
// eslint-disable-next-line import/no-unresolved -- resolved through the package self-reference or isolated-fixture bridge.
import { createFileBatchStore, runResumableBatch } from '@wharfie/wharfie/app';

/**
 * Append one line per effect to a file, so a repeated effect is visible.
 * @param {{mode?: string}} input - `hold` stops the thread after the first commit, `stuck` never settles and never commits, `broken` cannot select.
 * @param {import('@wharfie/wharfie/app').ActivityRuntime} runtime - Activity context.
 * @returns {Promise<import('@wharfie/wharfie/app').BatchProgress>} - Redacted counts.
 */
export function advance({ mode }, runtime) {
  const root = process.env.BATCH_FIXTURE_ROOT;
  if (!root) throw new Error('Missing test directory.');
  const destination = join(root, 'effects');
  const committed = () =>
    existsSync(destination)
      ? readFileSync(destination, 'utf8').split('\n')
      : [];
  return runResumableBatch({
    store: createFileBatchStore(root),
    queue: 'private-queue',
    signal: runtime.signal,
    maxItems: 10,
    totalBudgetMs: 20_000,
    itemBudgetMs: mode === 'stuck' ? 50 : 10_000,
    next: ({ after }) => {
      if (mode === 'broken') {
        throw Object.assign(new Error('private-error'), {
          code: 'private-code',
          details: { path: 'private-path' },
        });
      }
      const key = ['private-key-1', 'private-key-2'].find(
        (candidate) => after === null || candidate > after,
      );
      return key ? { key, workId: 'private-work' } : null;
    },
    verify: ({ operationId }) =>
      committed().includes(operationId) ? 'committed' : 'safe-to-run',
    perform({ operationId }) {
      if (mode === 'stuck') return new Promise(() => {});
      appendFileSync(destination, `${operationId}\n`, {
        flush: true,
        mode: 0o600,
      });
      if (mode === 'hold') {
        // The test kills the process here: committed, but not recorded.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      }
    },
  });
}
