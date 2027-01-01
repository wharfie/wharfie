import { describe, expect, it } from '@jest/globals';
import { cliExamples } from './commands.js';

describe('docs command surface', () => {
  it('documents the installed service lifecycle on the packaged host', async () => {
    const { commands, page } = await cliExamples('service');
    expect(commands).toContain('<app> wharfie service install');
    expect(commands).toContain('<app> wharfie service status --json');
    expect(commands).toContain('<desired-app> wharfie service converge');
    expect(commands).toContain('<next-app> wharfie service update');
    expect(commands).toContain('<next-app> wharfie service rollback');
    expect(commands).toContain('<next-app> wharfie service recover');
    expect(commands).toContain('<app> wharfie service uninstall');
    expect(commands).toContain(
      '<app> wharfie service purge --confirm-data-loss <app-id>',
    );
    expect(commands).toContain('<next-app> wharfie service update [--drain]');
    expect(commands).toContain('<selected-app> wharfie service prune --json');
    expect(page).toContain('`READY` while activation reports `QUIESCING`');
    expect(page).toMatch(
      /verify\s+release of coordinator\s+authority before selecting the target/u,
    );
  });
});
