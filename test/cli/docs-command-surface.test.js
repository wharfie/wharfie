import { describe, expect, it } from '@jest/globals';

import { promises as fsp } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

const docsToCheck = [
  'README.md',
  'src/cli/README.md',
  'docs/README.md',
  'docs/guides/golden-path.md',
  'docs/guides/quickstart.md',
  'docs/guides/cli-reference.md',
  'docs/guides/rust-applications.md',
  'docs/guides/rust-operations.md',
  'docs/guides/preview-release.md',
  'docs/guides/installation.md',
  'docs/guides/application-structure.md',
  'contributing/FAQ.md',
  'contributing/project.md',
];

const staleCommands = [
  'wharfie deployment create',
  'wharfie deployment plan ',
  'wharfie deployment apply --plan',
  'wharfie deployment apply <deployment>',
  'wharfie deployment inspect <deployment-instance>',
  'wharfie deployment reconcile <deployment-instance>',
  'wharfie deployment destroy <deployment-instance>',
  '@wharfie/wharfie/deployment-profile',
  'wharfie project init',
  'wharfie project plan',
  'wharfie project apply',
  'wharfie project cost',
  'wharfie project dev',
  'wharfie config',
  'wharfie init',
  'wharfie build-self',
  'wharfie ops run --recover',
  '--operation-id',
  '<app> wharfie logs --app-id',
  '<app> wharfie output --app-id',
  'wharfie ops output --dir',
  '<app> wharfie ops cancel',
  '<app> wharfie ops start',
  '<app> wharfie deployment destroy --deployment-instance <id> --provider',
  '<app> wharfie deployment destroy --deployment-instance <id> --region',
  '<app> wharfie deployment destroy --deployment-instance <id> --location',
];

const staleClaims = [
  'Update and rollback remain unavailable',
  'runtime resource needs',
  'persisting local operations',
  'pure TypeScript path has a clean generated-SEA release proof',
  'There is no public workflow-start command yet',
  'schema-v5 redacted run view',
  'schema-v6 redacted run view',
  'Wharfie does not yet install it as an OS service',
  'The remaining evidence gate is a clean supported Linux/systemd service lifecycle',
  'Wharfie does not currently expose a purge command',
];

describe('docs command surface', () => {
  it('does not advertise unsupported command groups in public docs', async () => {
    const paths = [...docsToCheck];
    for await (const file of fsp.glob('docs/guides/{cli,rust}/**/*.md', {
      cwd: repoRoot,
    })) {
      paths.push(file);
    }
    const contents = await Promise.all(
      paths.map((relativePath) =>
        fsp.readFile(path.join(repoRoot, relativePath), 'utf8'),
      ),
    );

    for (const content of contents) {
      expect(content).not.toMatch(/^wharfie list(?:\s|$)/m);
      expect(content).not.toMatch(/^<app> wharfie run --activity/m);
      for (const staleCommand of staleCommands) {
        expect(content).not.toContain(staleCommand);
      }
      for (const staleClaim of staleClaims) {
        expect(content).not.toContain(staleClaim);
      }
    }
  });

  it('documents guarded preview and source-fallback installation paths', async () => {
    const installationDoc = await fsp.readFile(
      path.join(repoRoot, 'docs/guides/installation.md'),
      'utf8',
    );

    expect(installationDoc).toContain('npm ci');
    expect(installationDoc).toContain('node ./bin/wharfie --help');
    expect(installationDoc).toMatch(/standalone builder\s+binary/u);
    // The checkout can advance before the next preview is published.
    const publishedVersion = '0.0.20';
    const firstInstall = installationDoc.match(/^npm install .+$/mu)?.[0];
    expect(firstInstall).toBe(
      `npm install --save-dev @wharfie/wharfie@${publishedVersion} --save-exact`,
    );
    const quickstart = await fsp.readFile(
      path.join(repoRoot, 'docs/guides/quickstart.md'),
      'utf8',
    );
    expect(quickstart).toContain(
      `--branch v${publishedVersion} https://github.com/wharfie/wharfie.git`,
    );
    const readme = await fsp.readFile(path.join(repoRoot, 'README.md'), 'utf8');
    expect(readme).toContain(
      `https://github.com/wharfie/wharfie/releases/tag/v${publishedVersion}`,
    );
    const rustGuide = await fsp.readFile(
      path.join(repoRoot, 'docs/guides/rust-applications.md'),
      'utf8',
    );
    const source = `git = "https://github.com/wharfie/wharfie.git", tag = "v${publishedVersion}"`;
    expect(rustGuide).toContain(`wharfie-app = { ${source} }`);
    expect(rustGuide).toContain(`wharfie-resident = { ${source} }`);
    const mcpGuide = await fsp.readFile(
      path.join(repoRoot, 'docs/guides/rust/mcp.md'),
      'utf8',
    );
    expect(mcpGuide).toContain(
      `wharfie-resident = { ${source}, features = ["mcp"] }`,
    );
    expect(installationDoc).toContain('not ready for production use');
    expect(installationDoc).not.toContain('releases/latest');
    expect(installationDoc).not.toContain('install.sh');
    expect(installationDoc).not.toContain('install.ps1');

    await expect(
      fsp.access(path.join(repoRoot, 'install.sh')),
    ).rejects.toThrow();
    await expect(
      fsp.access(path.join(repoRoot, 'install.ps1')),
    ).rejects.toThrow();
  });
});
