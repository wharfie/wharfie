import { expect, it } from '@jest/globals';
import { rustExamples } from './guides.js';

it('distinguishes worker liveness from Rust schedule failure thresholds', async () => {
  const { page: health, commands } = await rustExamples('health');
  expect(commands).toContain('doctor --require-worker');
  expect(health).toMatch(
    /## Find a schedule that keeps failing\s+\*\*Not in v0\.0\.20\./u,
  );
  expect(commands).toContain('trigger-status --human');
  expect(commands).toContain(
    'trigger-status --max-consecutive-failures 3 --max-success-age 24h',
  );
  expect(commands).toContain(
    'trigger-status --schedule nightly --max-success-age 2d',
  );
  expect(health).toContain('No worker has observed a schedule.');
  expect(health).toMatch(/unobserved\s+schedule with `--schedule` exits 1/u);
  expect(health).toMatch(/exits 2 if\s+any selected schedule has an issue/u);
  expect(health).toContain('`no-recent-success`');
  expect(health).toContain('`consecutive-failures-unknown`');
});
