import { describe, expect, it } from '@jest/globals';
import { cliExamples } from './commands.js';

describe('docs command surface', () => {
  it('documents provider selectors and release actions on the self-deployable host', async () => {
    const { commands, page } = await cliExamples('deployment');
    expect(commands).toContain(
      '<app> wharfie deployment apply --deployment <logical-id> --provider aws --region <region> --allow-ssh-from <ipv4/32>...',
    );
    expect(commands).toContain(
      '<app> wharfie deployment apply --deployment <logical-id> --provider hetzner --location <name> --allow-ssh-from <ipv4/32>...',
    );
    expect(commands).toContain(
      '<app> wharfie deployment preview --deployment <logical-id> --provider aws --region <region> --allow-ssh-from <ipv4/32>...',
    );
    expect(commands).toContain(
      '<app> wharfie deployment preview --deployment <logical-id> --provider hetzner --location <name> --allow-ssh-from <ipv4/32>...',
    );
    expect(commands).toContain(
      '<next-app> wharfie deployment update --deployment-instance <id> [--data-root <absolute>] [--json]',
    );
    expect(commands).toContain(
      '<app> wharfie deployment rollback --deployment-instance <id> [--data-root <absolute>] [--json]',
    );
    expect(commands).toContain(
      '<app> wharfie deployment recover --deployment-instance <id> [--data-root <absolute>] [--json]',
    );
    expect(commands).toContain(
      '<app> wharfie deployment destroy --deployment-instance <id> --confirm-data-loss <incarnation-id> [--data-root <absolute>] [--json]',
    );
    expect(page).toContain('wharfie app package --self-deployable');
    expect(page).toContain('ordinary credential chain');
    expect(page).toContain('`HCLOUD_TOKEN`');
    expect(page).toContain(
      'Packaged `deployment inspect` and `deployment reconcile` are not exposed',
    );
  });
});
