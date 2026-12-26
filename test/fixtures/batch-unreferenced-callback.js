import { setTimeout as delay } from 'node:timers/promises';

import { createFileBatchStore, runResumableBatch } from '../../src/app.js';

// Run with --expose-gc. Nothing here keeps the stuck callback's promise, so a
// lease that is only reachable through it would be collected and its lock lost.
const collectGarbage = /** @type {{gc?: () => void}} */ (globalThis).gc;
if (!collectGarbage) throw new Error('Run with --expose-gc.');

const options = {
  store: createFileBatchStore(process.argv[2]),
  queue: 'reports',
  maxItems: 100,
  totalBudgetMs: 10_000,
  itemBudgetMs: 20,
  settleGraceMs: 5,
  next: (/** @type {{after: string | null}} */ { after }) =>
    after === null ? { key: 'a', workId: '1' } : null,
  perform: () => new Promise(() => {}),
};

const first = await runResumableBatch(options);
for (let round = 0; round < 10; round++) {
  collectGarbage();
  await delay(10);
}
const second = await runResumableBatch(options);
process.stdout.write(JSON.stringify([first.reason, second.reason]));
