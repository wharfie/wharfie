import { describe, expect, it } from '@jest/globals';
import { cliExamples } from './commands.js';

describe('docs command surface', () => {
  it('documents the trusted redacted effect-reconciliation contract', async () => {
    const { commands, page } = await cliExamples('effects');
    expect(commands).toContain(
      'wharfie ops reconcile-effect --run-id <run-id> --effect-id <effect-id> --reconciliation-id <stable-id> --confirm-runner-stopped',
    );
    expect(commands).toContain(
      '<app> wharfie reconcile-effect --run-id <run-id> --effect-id <effect-id> --reconciliation-id <stable-id> --confirm-runner-stopped',
    );
    expect(page).toContain('app-scoped LMDB local-owner protocol');
    expect(page).toContain('after a lost response');
    expect(page).toContain('redacted');
  });

  it('documents the finite public managed-effect successor contract', async () => {
    const { commands, page: document } = await cliExamples('effects');

    expect(commands).toContain(
      'wharfie ops retry-effect --run-id <run-id> --effect-id <effect-id> --successor-id <stable-id> --confirm-runner-stopped',
    );
    expect(commands).toContain(
      '<app> wharfie retry-effect --run-id <run-id> --effect-id <effect-id> --successor-id <stable-id> --confirm-runner-stopped',
    );
    expect(document).toContain('after a lost response');
    expect(document).toContain('one retained target');
    expect(document).toContain('redacted `--json`');
    expect(document).toContain('dedicated effect-only lifecycle');
    expect(document).toMatch(
      /never\s+redispatches\s+the\s+abandoned authored activity/,
    );
    expect(document).toContain('not generic handler\nretry or compensation');
  });
});
