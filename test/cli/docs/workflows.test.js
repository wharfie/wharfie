import { describe, expect, it } from '@jest/globals';
import { readDoc, readLeaf } from './guides.js';
import { cliExamples } from './commands.js';

describe('docs command surface', () => {
  it('documents the public linear workflow operator boundary', async () => {
    const { page, commands } = await cliExamples('workflows');
    expect(commands).toContain(
      'wharfie ops start --workflow <workflow-id> --dir ./path/to/app',
    );
    expect(commands).toContain('<app> wharfie start --workflow <workflow-id>');
    expect(page).toContain('reused: true');
    expect(page).toMatch(/activity[\s\S]*timer[\s\S]*signal/i);
    expect(await readLeaf('cli/inspection.md')).toMatch(
      /workflow-aware|workflow cursor|activation-aware cursor/,
    );
    const documents = await Promise.all([
      readDoc('docs/guides/application-structure.md'),
      readDoc('src/cli/README.md'),
    ]);

    for (const document of documents) {
      expect(document).toContain('wharfie ops start');
      expect(document).toContain('<app> wharfie start');
      expect(document).toContain('wharfie ops signal');
      expect(document).toContain('<app> wharfie signal');
      expect(document).toMatch(/activity[\s\S]*timer[\s\S]*signal/i);
      expect(document).toMatch(
        /workflow-aware|workflow cursor|activation-aware cursor/,
      );
      expect(document).toMatch(
        /workflow\s+cancellation|workflow `cancel`|run-level `cancel`/i,
      );
      expect(document).toContain('stable-delivery-id');
      expect(document).toContain('early-signal');
      expect(document).toContain('unexpected-signal');
      expect(document).toContain('late-signal');
      expect(document).toContain('schema-v8');
    }
  });
});
