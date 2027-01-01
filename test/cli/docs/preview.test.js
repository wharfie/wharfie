import { describe, expect, it } from '@jest/globals';

import { promises as fsp } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { checkExamples } from './commands.js';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

describe('docs command surface', () => {
  it('uses matching tarballs in the bundled installation examples', async () => {
    const { version } = JSON.parse(
      await fsp.readFile(path.join(repoRoot, 'package.json'), 'utf8'),
    );
    for (const file of [
      'README.md',
      'examples/hello-world/README.md',
      'packages/aws/README.md',
    ]) {
      const text = await fsp.readFile(path.join(repoRoot, file), 'utf8');
      const core = `wharfie-wharfie-${version}.tgz`;
      const aws = `wharfie-aws-${version}.tgz`;
      const expected = file === 'packages/aws/README.md' ? [core, aws] : [core];
      expect([...new Set(text.match(/wharfie-[\w.-]+\.tgz/gu))]).toEqual(
        expected,
      );
      expect(text).not.toMatch(/@wharfie\/(?:aws|wharfie)@\d|--branch v\d/u);
    }
  });

  it('keeps the single-host developer preview on the packaged command surface', async () => {
    const document = await fsp.readFile(
      path.join(repoRoot, 'docs/guides/developer-preview.md'),
      'utf8',
    );
    await checkExamples(document);
    const normalized = document
      .replace(/\\\s*\n\s*/g, ' ')
      .replace(/\s+/g, ' ');

    expect(normalized).toContain(
      'npm pack --ignore-scripts --pack-destination /absolute/path/to/wharfie-handoff',
    );
    expect(normalized).toContain(
      'cp -R node_modules/@wharfie/wharfie/examples/steady-file ./steady-file',
    );
    expect(normalized).toContain(
      './node_modules/.bin/wharfie app manifest ./steady-file',
    );
    expect(normalized).toContain(
      './node_modules/.bin/wharfie app package ./steady-file --target node24.13.1-linux-x64-glibc --output-dir ./dist --json',
    );
    expect(normalized).toContain(
      '<steady-file> wharfie start --json -- /absolute/path/to/artifact.tar',
    );
    expect(normalized).toContain(
      '<steady-file> wharfie service install --json',
    );
    expect(normalized).toContain(
      '<steady-file> wharfie list --limit 10 --json',
    );
    expect(normalized).toContain(
      '<steady-file> wharfie inspect --run-id <run-id> --json',
    );
    expect(normalized).toContain(
      '<steady-file> wharfie output --run-id <run-id> --confirm-sensitive-output --json',
    );
    expect(normalized).toContain(
      '<steady-file> wharfie service uninstall --json',
    );
    expect(normalized).toContain(
      '<steady-file> wharfie service purge --confirm-data-loss steady-file-demo --json',
    );
    await expect(
      fsp.access(path.join(repoRoot, 'examples', 'steady-file', 'README.md')),
    ).resolves.toBeUndefined();
  });
});
