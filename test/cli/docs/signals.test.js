import { describe, expect, it } from '@jest/globals';
import { cliExamples } from './commands.js';

describe('docs command surface', () => {
  it('shows how to deliver and retry a signal on each host', async () => {
    const { commands, page } = await cliExamples('signals');
    expect(commands).toContain(
      'wharfie ops signal --run-id <run-id> --signal <signal-step-id>',
    );
    expect(commands).toContain(
      '<app> wharfie signal --run-id <run-id> --signal <signal-step-id>',
    );
    for (const prefix of ['wharfie ops', '<app> wharfie']) {
      expect(commands.split('\n')).toContain(
        `${prefix} signal --run-id <run-id> --signal <signal-step-id> --delivery-id <stable-delivery-id> --payload '{"approved":true}'`,
      );
    }
    expect(page).toContain('stable-delivery-id');
    expect(page).toContain('early-signal');
    expect(page).toContain('unexpected-signal');
    expect(page).toContain('late-signal');
  });
});
