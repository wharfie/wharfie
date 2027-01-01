import { describe, expect, it } from '@jest/globals';

import { promises as fsp } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { renderTerminalSafeJson as renderCanonicalTerminalSafeJson } from '../../../src/host/json/terminal-safe-json.js';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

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
});
