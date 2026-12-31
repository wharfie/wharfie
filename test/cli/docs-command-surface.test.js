/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { describe, expect, it } from '@jest/globals';
import { promises as fsp } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

import appApi, {
  createFileBatchStore,
  defineApp,
  invokeActivity,
  runResumableBatch,
  workloadProgress,
} from '../../src/app.js';
import { createSourceAppCommand } from '../../src/cli/cmds/app.js';
import { createSourceOpsCommand } from '../../src/cli/cmds/ops.js';
import { createProgram as createPackagedOperatorProgram } from '../../src/cli/packaged/index.js';
import {
  isOperatorInvocation,
  OPERATOR_NAMESPACE,
} from '../../src/cli/packaged/packaged-app-entry.js';
import { renderTerminalSafeJson as renderCanonicalTerminalSafeJson } from '../../src/host/json/terminal-safe-json.js';
import * as singleNodeDeploymentApi from '../../src/single-node-deployment.js';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

const docsToCheck = [
  'README.md',
  'src/cli/README.md',
  'docs/README.md',
  'docs/guides/golden-path.md',
  'docs/guides/quickstart.md',
  'docs/guides/cli-reference.md',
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

/**
 * @param {import('commander').Command} parent
 * @param {string} name
 * @returns {import('commander').Command}
 */
function findCommand(parent, name) {
  const command = parent.commands.find(
    (candidate) => candidate.name() === name,
  );
  if (!command) {
    throw new Error(`Expected '${parent.name()} ${name}' command.`);
  }
  return command;
}

/**
 * @param {import('commander').Command} command
 * @param {{
 *   name: string,
 *   arguments?: Array<{name: string, required: boolean, variadic: boolean}>,
 *   options: string[],
 *   requiredOptions?: string[]
 * }} expected
 */
function expectCommandShape(
  command,
  { name, arguments: expectedArguments = [], options, requiredOptions = [] },
) {
  expect(command.name()).toBe(name);
  expect(
    command.registeredArguments.map((argument) => ({
      name: argument.name(),
      required: argument.required,
      variadic: argument.variadic,
    })),
  ).toEqual(expectedArguments);
  expect(command.options.map((option) => option.long).sort()).toEqual(
    [...options].sort(),
  );
  expect(
    command.options
      .filter((option) => option.mandatory)
      .map((option) => option.long)
      .sort(),
  ).toEqual([...requiredOptions].sort());
}

describe('docs command surface', () => {
  it('renders the demo named invocation argv as terminal-inert JSON', async () => {
    const demoModule = await import(
      pathToFileURL(path.join(repoRoot, 'examples/hello-world/scripts/demo.js'))
        .href
    );
    const hostileName = [
      'Ada',
      '\u009b',
      '\u2028',
      '\u2029',
      '\u202e',
      '\ud800',
      'Lovelace',
    ].join('');
    const argv = [
      './hello',
      'wharfie',
      'run',
      '--name',
      'first-run',
      '--',
      hostileName,
    ];

    const rendered = demoModule.renderTerminalSafeJson(argv);

    expect(rendered).toBe(renderCanonicalTerminalSafeJson(argv));
    expect(rendered).toContain('\\u009b');
    expect(rendered).toContain('\\u2028');
    expect(rendered).toContain('\\u2029');
    expect(rendered).toContain('\\u202e');
    expect(rendered).toContain('\\ud800');
    expect(rendered).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u);
    expect(JSON.parse(rendered)).toEqual(argv);
  });

  it('keeps the magnetic copied starter small, separated, and release-gated', async () => {
    const [
      rootMetadataSource,
      starterMetadataSource,
      starterReadme,
      canonicalManifest,
      demoSource,
      verificationSource,
      playgroundReadme,
      quickstart,
      workflow,
    ] = await Promise.all(
      [
        'package.json',
        'examples/hello-world/package.json',
        'examples/hello-world/README.md',
        'examples/hello-world/app/wharfie.app.js',
        'examples/hello-world/scripts/demo.js',
        'scripts/verify-magnetic-first-run.js',
        'examples/hello-world/playground/README.md',
        'docs/guides/quickstart.md',
        '.github/workflows/ci.yml',
      ].map((relativePath) =>
        fsp.readFile(path.join(repoRoot, relativePath), 'utf8'),
      ),
    );
    const rootMetadata = JSON.parse(rootMetadataSource);
    const starterMetadata = JSON.parse(starterMetadataSource);

    expect(starterMetadata.devDependencies['@wharfie/wharfie']).toBe(
      rootMetadata.version,
    );
    expect(starterMetadata.engines).toEqual({ node: '>=24.13.1 <25' });
    expect(starterMetadata).not.toHaveProperty('packageManager');
    expect(starterMetadata.scripts.demo).toBe('node ./scripts/demo.js');
    expect(rootMetadata.scripts['verify:magnetic-first-run']).toBe(
      'node ./scripts/verify-magnetic-first-run.js',
    );
    expect(rootMetadata.files).toContain('examples/hello-world/');
    expect(canonicalManifest.trim()).toBe(
      [
        "import { defineApp } from '@wharfie/wharfie/app';",
        '',
        'export default defineApp({',
        "  id: 'hello-world',",
        "  main: './hello.js',",
        '});',
      ].join('\n'),
    );
    expect(starterReadme.indexOf('npm run demo -- Ada')).toBeLessThan(
      starterReadme.indexOf('npm run hello -- Ada'),
    );
    expect(demoSource).toContain('canonicalAppRoot');
    expect(demoSource).toContain('showcaseAppRoot');
    expect(demoSource).toContain('hideDisposableAcceptanceBuilder');
    expect(demoSource).toContain('createArtifactEnvironment');
    expect(verificationSource).toContain(
      'WHARFIE_MAGNETIC_ACCEPTANCE_BUILDER_ROOT: starterRoot',
    );
    expect(verificationSource).toContain('const installArgs =');
    expect(verificationSource).toContain("'--ignore-scripts'");
    expect(verificationSource).toContain("npm_config_ignore_scripts: 'true'");
    expect(demoSource).toContain("'--confirm-sensitive-output'");
    expect(demoSource).toContain(
      '3. Kill it, confirm authority replacement, then repeat the identical named invocation',
    );
    expect(demoSource).toContain(
      'const foregroundArgvJson = renderTerminalSafeJson([',
    );
    expect(
      demoSource.split('named invocation argv (JSON data):').length - 1,
    ).toBe(2);
    expect(demoSource).not.toContain("foregroundArgs.join(' ')");
    expect(demoSource).toContain(
      '$ ./hello wharfie coordinator inspect --json',
    );
    expect(demoSource).toContain(
      '$ ./hello wharfie coordinator takeover --inspection-file',
    );
    expect(demoSource).toContain("'--confirm-authority-replacement'");
    expect(demoSource).toContain("flag: 'wx'");
    expect(demoSource).toContain('mode: 0o600');
    expect(demoSource).toContain(
      'Operator confirmed exact authority replacement and released its temporary successor',
    );
    expect(demoSource).toContain(
      'Original named run resumed and retained its result',
    );
    expect(demoSource).not.toContain(
      'One command owns start, execution, recovery, and result',
    );
    expect(demoSource).toContain(
      'The identical named invocation resumed committed work',
    );
    expect(demoSource).not.toContain('The identical foreground command');
    expect(demoSource).toContain(
      'Later process verified the retained terminal output',
    );
    expect(demoSource).not.toContain('/Users/');
    expect(demoSource).not.toContain('file:');
    expect(playgroundReadme).toContain('not onboarding');
    expect(quickstart).toContain('npm run verify:magnetic-first-run');
    expect(workflow).toContain('magnetic-first-run:');
    expect(workflow).toContain('npm run verify:magnetic-first-run');
  });

  it('keeps the runtime app API aligned with its declared public exports', async () => {
    const runtimeModule = await import('../../src/app.js');

    expect(Object.keys(runtimeModule).sort()).toEqual([
      'createFileBatchStore',
      'default',
      'defineApp',
      'invokeActivity',
      'runResumableBatch',
      'workloadProgress',
    ]);
    expect(appApi).toEqual({
      createFileBatchStore,
      defineApp,
      invokeActivity,
      runResumableBatch,
      workloadProgress,
    });
  });

  it('exposes the provider-neutral single-node authoring API', () => {
    expect(Object.keys(singleNodeDeploymentApi).sort()).toEqual([
      'SINGLE_NODE_DEPLOYMENT_MODE',
      'SINGLE_NODE_MACHINE',
      'createAwsSingleNodeDeploymentProvider',
      'createHetznerSingleNodeDeploymentProvider',
      'createSingleNodeDeploymentIntent',
    ]);
  });

  it('does not advertise unsupported command groups in public docs', async () => {
    const contents = await Promise.all(
      docsToCheck.map((relativePath) =>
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
    expect(rustGuide).toContain(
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

  it('narrows the published npm surface to supported CLI modules', async () => {
    const packageJson = JSON.parse(
      await fsp.readFile(path.join(repoRoot, 'package.json'), 'utf8'),
    );

    expect(packageJson.files).not.toContain('src/core/**');
    for (const root of [
      'application-state',
      'contracts',
      'deployment',
      'execution',
      'host',
      'ledger',
      'operator',
      'packaging',
      'service',
      'storage',
    ])
      expect(packageJson.files).toContain(`src/${root}/**`);
    expect(packageJson.files).toContain('src/cli/**');
    expect(packageJson.files).not.toContain('src/');
    expect(
      packageJson.files.some((/** @type {string} */ entry) =>
        entry.startsWith('!'),
      ),
    ).toBe(false);
    expect(Object.keys(packageJson.exports).sort()).toEqual([
      '.',
      './app',
      './package.json',
      './single-node-deployment',
    ]);
    expect(packageJson.files).not.toContain('src/deployment-profile.js');
    expect(packageJson.files).not.toContain('src/deployment-profile.d.ts');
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

  it('keeps the single-host developer preview on the packaged command surface', async () => {
    const document = await fsp.readFile(
      path.join(repoRoot, 'docs/guides/developer-preview.md'),
      'utf8',
    );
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

  it('keeps every steady-file golden-path invocation on the mounted command surface', async () => {
    const document = await fsp.readFile(
      path.join(repoRoot, 'docs/guides/golden-path.md'),
      'utf8',
    );
    const normalized = document
      .replace(/\\\s*\n\s*/g, ' ')
      .replace(/\s+/g, ' ');

    expect(normalized).toContain(
      'node ./examples/steady-file/local.js /absolute/path/to/artifact.tar',
    );
    expect(normalized).toContain(
      'node ./bin/wharfie app manifest ./examples/steady-file',
    );
    expect(normalized).toContain(
      'node ./bin/wharfie ops start --dir ./examples/steady-file --json -- /absolute/path/to/artifact.tar',
    );
    expect(normalized).toContain(
      `node ./bin/wharfie ops start --dir ./examples/steady-file --workflow verify-stable --input '{"path":"/absolute/path/to/artifact.tar"}' --idempotency-key artifact-build-42 --json`,
    );
    expect(normalized).toContain(
      'node ./bin/wharfie ops worker --dir ./examples/steady-file',
    );
    expect(normalized).toContain(
      'node ./bin/wharfie ops inspect --run-id <run-id> --json',
    );
    expect(normalized).toContain(
      'node ./bin/wharfie ops output --app-id steady-file-demo --run-id <run-id> --confirm-sensitive-output --json',
    );
    expect(normalized).toContain(
      'node ./bin/wharfie app package ./examples/steady-file --target node24.13.1-darwin-arm64 --json',
    );
    expect(document).toContain('--target node24.13.1-linux-x64-glibc');
    expect(document).toContain('--target node24.13.1-linux-arm64-glibc');
    expect(normalized).toContain(
      '<steady-file-artifact> /absolute/path/to/artifact.tar',
    );
    expect(normalized).toContain(
      '<steady-file-artifact> wharfie start --json -- /absolute/path/to/artifact.tar',
    );
    expect(normalized).toContain('<steady-file-artifact> wharfie worker');
    expect(normalized).toContain(
      '<steady-file-artifact> wharfie output --run-id <run-id> --confirm-sensitive-output --json',
    );
    expect(normalized).toContain(
      '<steady-file-a> wharfie start --json -- /absolute/path/to/artifact.tar',
    );
    expect(normalized).toContain(
      '<steady-file-a> wharfie list --limit 10 --json',
    );
    expect(normalized).toContain(
      '<steady-file-a> wharfie inspect --run-id <run-id> --json',
    );
    expect(normalized).toContain(
      '<steady-file-a> wharfie service status --json',
    );
    expect(normalized).toContain(
      '<steady-file-a> wharfie service install --json',
    );
    expect(normalized).toContain(
      '<steady-file-b> wharfie service update --json',
    );
    expect(normalized).toContain(
      '<steady-file-b> wharfie service rollback --json',
    );
    expect(normalized).toContain(
      '<steady-file-a> wharfie service uninstall --json',
    );
    expect(normalized).toContain(
      '<steady-file-a> wharfie service prune --json',
    );
    expect(normalized).toContain(
      '<steady-file-a> wharfie service purge --confirm-data-loss steady-file-demo --json',
    );

    await expect(
      fsp.access(path.join(repoRoot, 'examples', 'steady-file', 'local.js')),
    ).resolves.toBeUndefined();
    expect(OPERATOR_NAMESPACE).toBe('wharfie');
    expect(
      isOperatorInvocation([
        'node',
        '<steady-file-artifact>',
        '/absolute/path/to/artifact.tar',
      ]),
    ).toBe(false);
    expect(
      isOperatorInvocation([
        'node',
        '<steady-file-artifact>',
        'wharfie',
        'start',
      ]),
    ).toBe(true);

    const sourceApp = createSourceAppCommand();
    expect(sourceApp.name()).toBe('app');
    expectCommandShape(findCommand(sourceApp, 'manifest'), {
      name: 'manifest',
      arguments: [{ name: 'dir', required: false, variadic: false }],
      options: ['--json', '--no-pretty'],
    });
    expectCommandShape(findCommand(sourceApp, 'prepare-inputs'), {
      name: 'prepare-inputs',
      arguments: [{ name: 'dir', required: false, variadic: false }],
      options: ['--out', '--capabilities'],
    });
    expectCommandShape(findCommand(sourceApp, 'package'), {
      name: 'package',
      arguments: [{ name: 'dir', required: false, variadic: false }],
      options: [
        '--output-dir',
        '--target',
        '--macos-signing-identity',
        '--self-deployable',
        '--json',
        '--no-pretty',
      ],
    });

    const sourceOps = createSourceOpsCommand();
    expect(sourceOps.name()).toBe('ops');
    expectCommandShape(findCommand(sourceOps, 'start'), {
      name: 'start',
      arguments: [{ name: 'appArgs', required: false, variadic: true }],
      options: [
        '--dir',
        '--workflow',
        '--idempotency-key',
        '--input',
        '--caller-metadata',
        '--json',
      ],
    });
    expectCommandShape(findCommand(sourceOps, 'worker'), {
      name: 'worker',
      options: ['--dir'],
    });
    expectCommandShape(findCommand(sourceOps, 'inspect'), {
      name: 'inspect',
      options: ['--run-id', '--timing', '--json'],
    });
    expectCommandShape(findCommand(sourceOps, 'output'), {
      name: 'output',
      options: ['--app-id', '--run-id', '--confirm-sensitive-output', '--json'],
    });
    const sourceCoordinator = findCommand(sourceOps, 'coordinator');
    expectCommandShape(sourceCoordinator, {
      name: 'coordinator',
      options: [],
    });
    expectCommandShape(findCommand(sourceCoordinator, 'inspect'), {
      name: 'inspect',
      options: ['--app-id', '--json'],
      requiredOptions: ['--app-id'],
    });
    expectCommandShape(findCommand(sourceCoordinator, 'takeover'), {
      name: 'takeover',
      options: [
        '--app-id',
        '--inspection-file',
        '--coordinator-id',
        '--request-id',
        '--confirm-authority-replacement',
        '--json',
      ],
      requiredOptions: [
        '--app-id',
        '--inspection-file',
        '--coordinator-id',
        '--request-id',
      ],
    });

    const packagedOperator = createPackagedOperatorProgram();
    expect(packagedOperator.name()).toBe('wharfie');
    for (const operator of [sourceOps, packagedOperator]) {
      expectCommandShape(findCommand(operator, 'admission'), {
        name: 'admission',
        arguments: [{ name: 'action', required: true, variadic: false }],
        options: [
          '--if-version',
          '--from-revision',
          '--reset-schedule',
          '--timing',
          '--json',
          ...(operator === sourceOps ? ['--dir'] : []),
        ],
      });
      expectCommandShape(findCommand(operator, 'run-now'), {
        name: 'run-now',
        options: [
          '--schedule',
          '--idempotency-key',
          '--json',
          ...(operator === sourceOps ? ['--dir'] : []),
        ],
        requiredOptions: ['--schedule', '--idempotency-key'],
      });
    }
    expectCommandShape(findCommand(packagedOperator, 'run'), {
      name: 'run',
      arguments: [{ name: 'appArgs', required: false, variadic: true }],
      options: ['--name'],
      requiredOptions: ['--name'],
    });
    const packagedActivity = findCommand(packagedOperator, 'activity');
    expectCommandShape(packagedActivity, {
      name: 'activity',
      options: [],
    });
    expectCommandShape(findCommand(packagedActivity, 'run'), {
      name: 'run',
      options: [
        '--activity',
        '--input',
        '--caller-metadata',
        '--idempotency-key',
        '--json',
      ],
    });
    expectCommandShape(findCommand(packagedOperator, 'start'), {
      name: 'start',
      arguments: [{ name: 'appArgs', required: false, variadic: true }],
      options: [
        '--workflow',
        '--idempotency-key',
        '--input',
        '--caller-metadata',
        '--json',
      ],
    });
    expectCommandShape(findCommand(packagedOperator, 'worker'), {
      name: 'worker',
      options: ['--enroll-supervisor', '--supervised'],
    });
    expectCommandShape(findCommand(packagedOperator, 'list'), {
      name: 'list',
      options: ['--limit', '--cursor', '--json'],
    });
    expectCommandShape(findCommand(packagedOperator, 'inspect'), {
      name: 'inspect',
      options: ['--run-id', '--timing', '--json'],
    });
    expectCommandShape(findCommand(packagedOperator, 'output'), {
      name: 'output',
      options: ['--run-id', '--confirm-sensitive-output', '--json'],
    });
    const packagedCoordinator = findCommand(packagedOperator, 'coordinator');
    expectCommandShape(packagedCoordinator, {
      name: 'coordinator',
      options: [],
    });
    expectCommandShape(findCommand(packagedCoordinator, 'inspect'), {
      name: 'inspect',
      options: ['--json'],
    });
    const packagedTakeover = findCommand(packagedCoordinator, 'takeover');
    expectCommandShape(packagedTakeover, {
      name: 'takeover',
      options: [
        '--inspection-file',
        '--inspection-stdin',
        '--drain-guard',
        '--coordinator-id',
        '--request-id',
        '--confirm-authority-replacement',
        '--json',
      ],
      requiredOptions: ['--coordinator-id', '--request-id'],
    });
    expect(packagedTakeover.helpInformation()).not.toContain('--drain-guard');
    const packagedService = findCommand(packagedOperator, 'service');
    expectCommandShape(packagedService, {
      name: 'service',
      options: [],
    });
    for (const action of [
      'install',
      'status',
      'converge',
      'update',
      'rollback',
      'uninstall',
      'prune',
    ]) {
      const command = findCommand(packagedService, action);
      const guarded = ['status', 'converge'].includes(action);
      expectCommandShape(command, {
        name: action,
        options:
          action === 'update'
            ? ['--json', '--drain', '--drain-from', '--drain-guard']
            : guarded
              ? ['--json', '--retained-transition']
              : ['--json'],
      });
      if (action === 'update')
        expect(command.helpInformation()).not.toContain('--drain-guard');
      if (guarded)
        expect(command.helpInformation()).not.toContain(
          '--retained-transition',
        );
    }
    expectCommandShape(findCommand(packagedService, 'purge'), {
      name: 'purge',
      options: ['--confirm-data-loss', '--json'],
    });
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
