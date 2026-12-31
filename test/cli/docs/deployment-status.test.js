import { describe, expect, it } from '@jest/globals';
import { cliExamples } from './commands.js';

describe('docs command surface', () => {
  it('uses the durable journal for read-only deployment status', async () => {
    const { commands, page } = await cliExamples('deployment-status');
    expect(commands).toContain(
      '<app> wharfie deployment status --deployment-instance <id> [--data-root <absolute>] [--json]',
    );
    expect(page).toContain(
      'joins it with an exact provider observation and the pinned guest',
    );
    expect(page).toContain(
      "authority is bound to the embedded app identity, not to the\nouter SEA's current revision",
    );
    expect(page).toContain(
      'It creates no missing local state and mutates neither cloud resources\nnor the guest',
    );
    expect(page).toContain(
      'Status accepts no\n`--provider`, `--region`, or `--location`',
    );
  });
});
