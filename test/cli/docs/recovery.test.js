import { describe, expect, it } from '@jest/globals';
import { cliExamples } from './commands.js';

describe('docs command surface', () => {
  it('keeps the recovery confirmation and cancellation identity on both hosts', async () => {
    const { commands, page } = await cliExamples('recovery');
    expect(commands).toContain(
      'wharfie ops recover --run-id <run-id> --confirm-runner-stopped',
    );
    expect(commands).toContain(
      'wharfie ops cancel --run-id <run-id> --request-id <stable-request-id>',
    );
    expect(commands).toContain(
      '<app> wharfie recover --run-id <run-id> --confirm-runner-stopped',
    );
    expect(commands).toContain(
      '<app> wharfie cancel --run-id <run-id> --request-id <stable-request-id>',
    );
    expect(page).toContain('original uncertainty event');
    expect(page).toMatch(
      /workflow\s+cancellation|workflow `cancel`|run-level `cancel`/i,
    );
  });
});
