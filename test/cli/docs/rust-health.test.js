import { expect, it } from '@jest/globals';
import { readLeaf } from './guides.js';

it('distinguishes worker liveness from Rust schedule failure thresholds', async () => {
  const health = await readLeaf('rust/health.md');
  expect(health).toContain('"$app" wharfie doctor --require-worker');
  expect(health).toMatch(
    /## Find a schedule that keeps failing\s+\*\*Not in v0\.0\.20\./u,
  );
  expect(health).toContain(
    '"$app" wharfie trigger-status --max-consecutive-failures 3 --max-success-age 24h',
  );
  expect(health).toContain(
    '"$app" wharfie trigger-status --schedule nightly --max-success-age 2d',
  );
  expect(health).toMatch(/exits 2 if\s+any selected schedule has an issue/u);
  expect(health).toContain('`no-recent-success`');
  expect(health).toContain('`consecutive-failures-unknown`');
});
