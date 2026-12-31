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
];

const staleClaims = [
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

  it('documents working source and packaged commands in the CLI reference', async () => {
    const reference = await fsp.readFile(
      path.join(repoRoot, 'docs/guides/cli-reference.md'),
      'utf8',
    );

    expect(reference).toContain('wharfie.app.js');
    expect(reference).toContain('wharfie app manifest ./path/to/app');
    expect(reference).toContain(
      `wharfie app run <activity-id> --dir ./path/to/app --input '{"who":"cli-user"}'`,
    );
    expect(reference).toContain(
      'wharfie ops run --activity <activity-id> --dir ./path/to/app',
    );
    expect(reference).toContain(
      'wharfie ops submit --activity <activity-id> --dir ./path/to/app',
    );
    expect(reference).toContain(
      'wharfie ops start --workflow <workflow-id> --dir ./path/to/app',
    );
    expect(reference).toContain(
      'wharfie ops signal --run-id <run-id> --signal <signal-step-id>',
    );
    expect(reference).toContain(
      'wharfie ops list --dir ./path/to/app --limit 50 --json',
    );
    expect(reference).toContain(
      'wharfie ops logs --app-id <app-id> --run-id <run-id> --attempt-id <attempt-id>',
    );
    expect(reference).toContain(
      'wharfie ops output --app-id <app-id> --run-id <run-id>',
    );
    expect(reference).toContain('wharfie ops worker --dir ./path/to/app');
    expect(reference).toContain(
      '<app> wharfie submit --activity <activity-id>',
    );
    expect(reference).toContain('<app> wharfie start --workflow <workflow-id>');
    expect(reference).toContain(
      '<app> wharfie signal --run-id <run-id> --signal <signal-step-id>',
    );
    expect(reference).toContain('<app> wharfie list --limit 50 --json');
    expect(reference).toContain(
      '<app> wharfie logs --run-id <run-id> --attempt-id <attempt-id>',
    );
    expect(reference).toContain('<app> wharfie output --run-id <run-id>');
    expect(reference).toContain('<app> wharfie worker');
    expect(reference).toContain('<app> wharfie service install');
    expect(reference).toContain('<app> wharfie service status --json');
    expect(reference).toContain('<desired-app> wharfie service converge');
    expect(reference).toContain('<next-app> wharfie service update');
    expect(reference).toContain('<next-app> wharfie service rollback');
    expect(reference).toContain('<next-app> wharfie service recover');
    expect(reference).toContain('<app> wharfie service uninstall');
    expect(reference).toContain(
      '<app> wharfie service purge --confirm-data-loss <app-id>',
    );
    expect(reference).toContain(
      '<app> wharfie deployment apply --deployment <logical-id> --provider aws --region <region> --allow-ssh-from <ipv4/32>...',
    );
    expect(reference).toContain(
      '<app> wharfie deployment apply --deployment <logical-id> --provider hetzner --location <name> --allow-ssh-from <ipv4/32>...',
    );
    expect(reference).toContain(
      '<app> wharfie deployment preview --deployment <logical-id> --provider aws --region <region> --allow-ssh-from <ipv4/32>...',
    );
    expect(reference).toContain(
      '<app> wharfie deployment preview --deployment <logical-id> --provider hetzner --location <name> --allow-ssh-from <ipv4/32>...',
    );
    expect(reference).toContain(
      '<app> wharfie deployment status --deployment-instance <id> [--data-root <absolute>] [--json]',
    );
    expect(reference).toContain(
      '<next-app> wharfie deployment update --deployment-instance <id> [--data-root <absolute>] [--json]',
    );
    expect(reference).toContain(
      '<app> wharfie deployment rollback --deployment-instance <id> [--data-root <absolute>] [--json]',
    );
    expect(reference).toContain(
      '<app> wharfie deployment recover --deployment-instance <id> [--data-root <absolute>] [--json]',
    );
    expect(reference).toContain(
      'joins it with an exact provider observation and the pinned guest',
    );
    expect(reference).toContain(
      "authority is bound to the embedded app identity, not to the\nouter SEA's current revision",
    );
    expect(reference).toContain(
      'It creates no missing local state and mutates neither cloud resources\nnor the guest',
    );
    expect(reference).toContain(
      'Status accepts no\n`--provider`, `--region`, or `--location`',
    );
    expect(reference).toContain(
      '<app> wharfie deployment destroy --deployment-instance <id> --confirm-data-loss <incarnation-id> [--data-root <absolute>] [--json]',
    );
    expect(reference).not.toContain(
      '<app> wharfie deployment destroy --deployment-instance <id> --provider',
    );
    expect(reference).not.toContain(
      '<app> wharfie deployment destroy --deployment-instance <id> --region',
    );
    expect(reference).not.toContain(
      '<app> wharfie deployment destroy --deployment-instance <id> --location',
    );
    expect(reference).toContain('wharfie app package --self-deployable');
    expect(reference).toContain('ordinary credential chain');
    expect(reference).toContain('`HCLOUD_TOKEN`');
    expect(reference).toContain(
      'Packaged `deployment inspect` and `deployment reconcile` are not exposed',
    );
    expect(reference).not.toContain('Update and rollback remain unavailable');
    expect(reference).toContain('--idempotency-key <stable-key>');
    expect(reference).not.toContain('--operation-id');
    expect(reference).toContain('append-only run → invocation → attempt');
    expect(reference).toContain('wharfie ops inspect --run-id <run-id>');
    expect(reference).toContain(
      'wharfie ops recover --run-id <run-id> --confirm-runner-stopped',
    );
    expect(reference).toContain(
      'wharfie ops cancel --run-id <run-id> --request-id <stable-request-id>',
    );
    expect(reference).toContain('<app> wharfie inspect --run-id <run-id>');
    expect(reference).toContain(
      '<app> wharfie recover --run-id <run-id> --confirm-runner-stopped',
    );
    expect(reference).toContain(
      '<app> wharfie cancel --run-id <run-id> --request-id <stable-request-id>',
    );
    expect(reference).toContain(
      'wharfie ops reconcile-effect --run-id <run-id> --effect-id <effect-id> --reconciliation-id <stable-id> --confirm-runner-stopped',
    );
    expect(reference).toContain(
      '<app> wharfie reconcile-effect --run-id <run-id> --effect-id <effect-id> --reconciliation-id <stable-id> --confirm-runner-stopped',
    );
    expect(reference).toContain(
      'wharfie ops retry-effect --run-id <run-id> --effect-id <effect-id> --successor-id <stable-id> --confirm-runner-stopped',
    );
    expect(reference).toContain(
      '<app> wharfie retry-effect --run-id <run-id> --effect-id <effect-id> --successor-id <stable-id> --confirm-runner-stopped',
    );
    expect(reference).not.toMatch(/^wharfie list(?:\s|$)/m);
    expect(reference).not.toContain('<app> wharfie logs --app-id');
    expect(reference).not.toContain('<app> wharfie output --app-id');
    expect(reference).not.toContain('wharfie ops output --dir');
    expect(reference).not.toContain('<app> wharfie ops cancel');
    expect(reference).not.toContain('<app> wharfie ops start');
  });

  it('documents the versioned local application-package handoff', async () => {
    const documents = await Promise.all(
      [
        'docs/guides/cli-reference.md',
        'src/cli/README.md',
        'docs/architecture/decisions/0030-versioned-application-package-receipt.md',
      ].map((relativePath) =>
        fsp.readFile(path.join(repoRoot, relativePath), 'utf8'),
      ),
    );

    for (const document of documents) {
      expect(document).toContain('wharfie.application.package');
      expect(document).toMatch(/schema-version\s+1/i);
      expect(document).toMatch(/local\s+discovery|discovery data/i);
      expect(document).toMatch(
        /not[\s\S]{0,80}authority|grant no .*authority/i,
      );
    }

    const reference = documents[0];
    expect(reference).toContain(
      'wharfie app package ./path/to/app --target linux-x64',
    );
    expect(reference).toContain('--json --no-pretty > package-receipt.json');
    expect(reference).toContain('package-receipt.json');
    expect(reference).toContain('receipt.artifactCount');
    expect(reference).toContain('receipt.artifacts[0].path');
    expect(reference).toContain('"$artifact_path" wharfie service converge');
    expect(reference).toContain('Bare `--no-pretty` still\nimplies JSON');
    expect(reference).toContain(
      '`--target` filters only a matrix declared in the manifest',
    );
  });

  it('documents the reset-era packaged command and storage migration', async () => {
    const [reference, cliReadme, storageDecision, packageDecision] =
      await Promise.all(
        [
          'docs/guides/cli-reference.md',
          'src/cli/README.md',
          'docs/architecture/decisions/0020-systemd-user-service-lifecycle.md',
          'docs/architecture/decisions/0030-versioned-application-package-receipt.md',
        ].map((relativePath) =>
          fsp.readFile(path.join(repoRoot, relativePath), 'utf8'),
        ),
      );

    expect(reference).toContain('<app> wharfie run --name greet-ada -- Ada');
    expect(reference).toContain('<app> wharfie activity run --activity greet');
    expect(reference).toContain('exit with 130 and 143 respectively');
    expect(reference).not.toMatch(/^<app> wharfie run --activity/m);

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

  it('documents the explicit sensitive activity-log disclosure boundary', async () => {
    const documents = await Promise.all(
      [
        'docs/guides/cli-reference.md',
        'src/cli/README.md',
        'docs/architecture/decisions/0023-sensitive-activity-log-disclosure.md',
      ].map((relativePath) =>
        fsp.readFile(path.join(repoRoot, relativePath), 'utf8'),
      ),
    );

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
    const documents = await Promise.all(
      [
        'docs/guides/cli-reference.md',
        'src/cli/README.md',
        'docs/architecture/decisions/0031-verified-sensitive-run-output.md',
      ].map((relativePath) =>
        fsp.readFile(path.join(repoRoot, relativePath), 'utf8'),
      ),
    );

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

  it('documents the public linear workflow operator boundary', async () => {
    const documents = await Promise.all(
      [
        'docs/guides/cli-reference.md',
        'docs/guides/application-structure.md',
        'src/cli/README.md',
      ].map((relativePath) =>
        fsp.readFile(path.join(repoRoot, relativePath), 'utf8'),
      ),
    );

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

    const reference = documents[0];
    expect(reference).toContain('schema-v8 redacted run view');
    expect(reference).toContain('reused: true');
    expect(reference).toContain('original uncertainty event');
    expect(reference).not.toContain('schema-v5 redacted run view');
    expect(reference).not.toContain('schema-v6 redacted run view');
  });

  it('documents the trusted redacted effect-reconciliation contract', async () => {
    const document = await fsp.readFile(
      path.join(repoRoot, 'docs/guides/cli-reference.md'),
      'utf8',
    );

    expect(document).toContain(
      'wharfie ops reconcile-effect --run-id <run-id> --effect-id <effect-id> --reconciliation-id <stable-id> --confirm-runner-stopped',
    );
    expect(document).toContain(
      '<app> wharfie reconcile-effect --run-id <run-id> --effect-id <effect-id> --reconciliation-id <stable-id> --confirm-runner-stopped',
    );
    expect(document).toContain('app-scoped LMDB local-owner protocol');
    expect(document).toContain('after a lost response');
    expect(document).toContain('redacted');
  });

  it('documents the finite public managed-effect successor contract', async () => {
    const document = await fsp.readFile(
      path.join(repoRoot, 'docs/guides/cli-reference.md'),
      'utf8',
    );

    expect(document).toContain(
      'wharfie ops retry-effect --run-id <run-id> --effect-id <effect-id> --successor-id <stable-id> --confirm-runner-stopped',
    );
    expect(document).toContain(
      '<app> wharfie retry-effect --run-id <run-id> --effect-id <effect-id> --successor-id <stable-id> --confirm-runner-stopped',
    );
    expect(document).toContain('after a lost response');
    expect(document).toContain('one retained target');
    expect(document).toContain('redacted `--json`');
    expect(document).toContain('dedicated effect-only lifecycle');
    expect(document).toMatch(
      /never\s+redispatches\s+the\s+abandoned authored activity/,
    );
    expect(document).toContain('not generic handler\nretry or compensation');
  });
});
