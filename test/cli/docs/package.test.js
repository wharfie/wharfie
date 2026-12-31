import { describe, expect, it } from '@jest/globals';
import { readDoc, readLeaf } from './guides.js';
import { cliExamples } from './commands.js';

describe('docs command surface', () => {
  it('documents the versioned local application-package handoff', async () => {
    const { page, commands } = await cliExamples('package');
    const documents = await Promise.all([
      page,
      readDoc('src/cli/README.md'),
      readDoc(
        'docs/architecture/decisions/0030-versioned-application-package-receipt.md',
      ),
    ]);

    for (const document of documents) {
      expect(document).toContain('wharfie.application.package');
      expect(document).toMatch(/schema-version\s+1/i);
      expect(document).toMatch(/local\s+discovery|discovery data/i);
      expect(document).toMatch(
        /not[\s\S]{0,80}authority|grant no .*authority/i,
      );
    }

    expect(commands).toContain(
      'wharfie app package ./path/to/app --target linux-x64',
    );
    expect(commands).toContain('--json --no-pretty > package-receipt.json');
    expect(page).toContain('package-receipt.json');
    expect(page).toContain('receipt.artifactCount');
    expect(page).toContain('receipt.artifacts[0].path');
    expect(commands).toContain('"$artifact_path" wharfie service converge');
    expect(page).toContain('Bare `--no-pretty` still\nimplies JSON');
    expect(page).toContain(
      '`--target` filters only a matrix declared in the manifest',
    );
  });

  it('documents the reset-era packaged command and storage migration', async () => {
    const [reference, cliReadme, storageDecision, packageDecision] =
      await Promise.all([
        readLeaf('cli/package.md'),
        readDoc('src/cli/README.md'),
        readDoc(
          'docs/architecture/decisions/0020-systemd-user-service-lifecycle.md',
        ),
        readDoc(
          'docs/architecture/decisions/0030-versioned-application-package-receipt.md',
        ),
      ]);

    const workflow = await cliExamples('workflows');
    expect(workflow.commands).toContain(
      '<app> wharfie run --name greet-ada -- Ada',
    );
    expect(workflow.commands).toContain(
      '<app> wharfie activity run --activity greet',
    );
    expect(workflow.page).toContain('exit with 130 and 143 respectively');

    for (const document of [reference, cliReadme, packageDecision]) {
      expect(document).toContain('--json --no-pretty');
      expect(document).toMatch(/bare `--no-pretty`/i);
      expect(document).toMatch(/compatibility/);
    }

    for (const document of [reference, cliReadme, storageDecision]) {
      expect(document).toContain('WHARFIE_DATA_ROOT');
      expect(document).toMatch(/canonical absolute/);
      expect(document).toMatch(/legacy|retired/i);
      expect(document).toMatch(/no automatic|does not automatically/);
    }
  });
});
