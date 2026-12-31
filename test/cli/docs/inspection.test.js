import { describe, expect, it } from '@jest/globals';
import { readDoc, readLeaf } from './guides.js';
import { cliExamples } from './commands.js';

describe('docs command surface', () => {
  it('keeps run and attempt selectors on their respective hosts', async () => {
    const { commands, page } = await cliExamples('inspection');
    expect(commands).toContain(
      'wharfie ops list --dir ./path/to/app --limit 50 --json',
    );
    expect(commands).toContain(
      'wharfie ops logs --app-id <app-id> --run-id <run-id> --attempt-id <attempt-id>',
    );
    expect(commands).toContain(
      'wharfie ops output --app-id <app-id> --run-id <run-id>',
    );
    expect(commands).toContain('<app> wharfie list --limit 50 --json');
    expect(commands).toContain(
      '<app> wharfie logs --run-id <run-id> --attempt-id <attempt-id>',
    );
    expect(commands).toContain('<app> wharfie output --run-id <run-id>');
    expect(commands).toContain('wharfie ops inspect --run-id <run-id>');
    expect(commands).toContain('<app> wharfie inspect --run-id <run-id>');
    expect(page).toContain('schema-v8 redacted run view');
  });

  it('documents the explicit sensitive activity-log disclosure boundary', async () => {
    const documents = await Promise.all([
      readLeaf('cli/inspection.md'),
      readDoc('src/cli/README.md'),
      readDoc(
        'docs/architecture/decisions/0023-sensitive-activity-log-disclosure.md',
      ),
    ]);

    for (const document of documents) {
      expect(document).toContain('wharfie ops logs');
      expect(document).toContain('<app> wharfie logs');
      expect(document).toContain('--confirm-sensitive-output');
      expect(document).toContain('application-sensitive-unredacted');
      expect(document).toMatch(/non-authoritative/i);
      expect(document).toMatch(/tail|tailing/);
    }
  });

  it('documents the explicit sensitive logical run-output boundary', async () => {
    const documents = await Promise.all([
      readLeaf('cli/inspection.md'),
      readDoc('src/cli/README.md'),
      readDoc(
        'docs/architecture/decisions/0031-verified-sensitive-run-output.md',
      ),
    ]);

    for (const document of documents) {
      const normalized = document
        .replace(/\\\s*\n\s*/g, ' ')
        .replace(/\s+/g, ' ');

      expect(normalized).toContain(
        'wharfie ops output --app-id <app-id> --run-id <run-id> --confirm-sensitive-output',
      );
      expect(normalized).toContain(
        '<app> wharfie output --run-id <run-id> --confirm-sensitive-output',
      );
      expect(document).toContain('wharfie.execution-ledger.run-output');
      expect(document).toContain('application-sensitive-unredacted');
      expect(document).toMatch(
        /non-authoritative|grants? no authority|authority `none`/i,
      );
      expect(normalized).toMatch(
        /raw application-controlled values.{0,160}(secret|internal-looking)/i,
      );
      expect(document).toMatch(/polling/i);
      expect(document).toMatch(/terminal/i);
      expect(document).toMatch(
        /inspect[\s\S]{0,100}redacted|redacted[\s\S]{0,100}inspect/i,
      );
    }
  });
});
