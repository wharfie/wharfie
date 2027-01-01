import path from 'node:path';
import ts from 'typescript';
import { roots } from './dependencies.js';

/** @typedef {import('./dependencies.js').Report} Report */
/** @typedef {Map<string,string>} Files */

export const portableTree =
  /^(?:conformance|engines|experiments\/blood-runtime|sdk\/(?:blood|go|python))\//u;

const entries = [
  'src/app.js',
  'src/app.d.ts',
  'src/single-node-deployment.js',
  'src/single-node-deployment.d.ts',
];
const testFiles = [
  'test/app-api.test.js',
  'test/ci-jest.js',
  'test/ci-jest.test.js',
  'test/run-jest.js',
  'test/run-jest.test.js',
];
const testRoots = new Set([
  ...roots,
  'recovery',
  'quarantine',
  'fixtures',
  'helpers',
  'scripts',
  'systemd',
  'types',
]);
const deaths = [
  'recovery/application-state-partial-hydration-recovery-crash-subprocess',
  'recovery/resident-coordinator-authority-crash-subprocess',
  'recovery/resident-authored-crash-subprocess',
  'recovery/reconstructed-resident-crash-subprocess',
];
const suites = new Map([
  ['test:replacement-process-death', deaths],
  [
    'test:replacement-input',
    [
      'storage/payload-store-local',
      'storage/payload-store-replicated',
      'service/resident-replacement-input',
      'service/replacement-input-store-local',
      'service/execution-ledger-store',
      'service/resident-execution-reconstruction',
      'service/unify-db-config',
      'application-state/application-state-history-checkpoint',
      'application-state/application-state-snapshot-control',
      'application-state/application-state-snapshot-distribution',
      'application-state/application-state-snapshot-lmdb',
      'recovery/application-state-snapshot-publication-crash-subprocess',
      'recovery/application-state-snapshot-transport-crash-subprocess',
      'recovery/reconstructed-resident-work-crossing',
      ...deaths,
      'ledger/application-state-coordinator-authority',
    ],
  ],
  ['test:native', ['packaging/kitchen-sink-native-externals']],
]);

/**
 * @param {Files} files - Git inventory.
 * @param {string} root - Real checkout root.
 * @param {Report} report - Failure sink.
 */
function programs(files, root, report) {
  const configs = [
    'tsconfig.json',
    'tsconfig.app-implementation.json',
    'tsconfig.test.json',
    'tsconfig.sea-verifier.json',
  ];
  const [strict, app, tests, sea] = configs.map((config) => {
    const text = files.get(config);
    if (!text) {
      report(config, 1, 'type-program', config);
      return new Set();
    }
    const input = ts.parseConfigFileTextToJson(config, text);
    const parsed = ts.parseJsonConfigFileContent(
      input.config ?? {},
      ts.sys,
      root,
      {},
      path.join(root, config),
    );
    for (const error of input.error ? [input.error] : parsed.errors) {
      report(
        config,
        1,
        'type-program',
        ts.flattenDiagnosticMessageText(error.messageText, ' '),
      );
    }
    if (
      !parsed.options.allowJs ||
      !parsed.options.checkJs ||
      !parsed.options.strict ||
      (config !== configs[3] &&
        (parsed.options.noImplicitAny === false ||
          parsed.options.strictNullChecks === false)) ||
      parsed.options.skipLibCheck
    )
      report(config, 1, 'type-options', 'strict checked JS and declarations');
    if (
      config === configs[2] &&
      parsed.options.paths?.lmdb?.[0] !== './test/types/lmdb-esm.d.ts'
    )
      report(config, 1, 'test-mapping', 'lmdb');
    return new Set(
      parsed.fileNames.map((file) =>
        path.relative(root, file).split(path.sep).join('/'),
      ),
    );
  });
  for (const file of files.keys()) {
    if (entries.includes(file) && file.endsWith('.js')) {
      if (!app.has(file)) report(configs[1], 1, 'implementation-root', file);
    } else if (
      /^(?:src|quarantine|packages\/aws|types)\/.*(?:\.[cm]?js|\.d\.[cm]?ts)$/u.test(
        file,
      )
    ) {
      if (!strict.has(file)) report(configs[0], 1, 'strict-root', file);
    } else if (/^test\/.*(?:\.js|\.ts)$/u.test(file) && !tests.has(file))
      report(configs[2], 1, 'test-root', file);
    else if (
      /^scripts\/(?:verify-package-sea\.js|packaging\/sea\/.*\.js)$/u.test(
        file,
      ) &&
      !sea.has(file) &&
      !strict.has(file)
    )
      report(configs[3], 1, 'proof-root', file);
  }
}

/**
 * Validate literal selectors as sets, including duplicates and their flags.
 * Never run package scripts or a workflow from the checkout.
 * @param {Files} files - Git inventory.
 * @param {Report} report - Failure sink.
 */
export function selectors(files, report) {
  const file = 'package.json';
  const text = files.get(file) ?? '';
  let pkg;
  try {
    pkg = JSON.parse(text);
  } catch {
    report(file, 1, 'package', file);
    return;
  }
  /** @type {(key:string)=>number} */
  const line = (key) =>
    text.slice(0, Math.max(0, text.indexOf(`"${key}"`))).split('\n').length;
  /** @type {Record<string,string>} */
  const scripts = pkg.scripts ?? {};
  if (
    pkg.main !== './src/cli/entry.js' ||
    pkg.bin?.wharfie !== './bin/wharfie' ||
    pkg.exports?.['.'] !== pkg.main
  )
    report(
      file,
      line('main'),
      'public-entry',
      'src/cli/entry.js / bin/wharfie',
    );
  for (const api of ['app', 'single-node-deployment']) {
    const entry = pkg.exports?.[`./${api}`];
    if (
      entry?.types !== `./src/${api}.d.ts` ||
      entry?.import !== `./src/${api}.js` ||
      entry.default !== entry.import
    )
      report(file, line('exports'), 'public-entry', api);
  }
  if (pkg.workspaces?.length !== 1 || pkg.workspaces[0] !== 'packages/aws')
    report(file, line('workspaces'), 'workspace', 'packages/aws');
  if (
    pkg.exports?.['./package.json'] !== './package.json' ||
    Object.keys(pkg.exports ?? {}).length !== 4
  )
    report(file, line('exports'), 'public-entry', 'exports');
  const pack = new Set([
    ...entries,
    ...roots.map((root) => `src/${root}/**`),
    'README.md',
    'wharfie.app.js',
    'bin/',
    'examples/README.md',
    'examples/hello-world/',
    'examples/mcp-greetings/',
    'examples/steady-file/',
  ]);
  for (const pattern of pkg.files ?? [])
    if (!pack.delete(pattern))
      report(file, line(pattern), 'package-root', pattern);
  for (const missing of pack)
    report(file, line('files'), 'package-root', missing);
  const coverage = pkg.jest?.collectCoverageFrom ?? [];
  if (
    coverage.length !== 2 ||
    !coverage.includes('src/**/*.js') ||
    !coverage.includes('quarantine/**/*.js')
  )
    report(file, line('jest'), 'coverage', 'src and quarantine');
  const global = pkg.jest?.coverageThreshold?.global;
  if (
    global?.branches !== 70 ||
    global?.functions !== 80 ||
    global?.lines !== 75 ||
    global?.statements !== 75
  )
    report(file, line('jest'), 'coverage', '70/80/75/75');
  if (
    pkg.jest?.testMatch?.length !== 1 ||
    pkg.jest.testMatch[0] !== '<rootDir>/test/**/*.test.js' ||
    [
      'testPathIgnorePatterns',
      'modulePathIgnorePatterns',
      'roots',
      'projects',
      'testRegex',
      'filter',
      'rootDir',
    ].some((key) => key in pkg.jest)
  )
    report(file, line('jest'), 'discovery', 'test/**/*.test.js');
  for (const [script, bases] of suites) {
    const tokens = (scripts[script] ?? '')
      .trim()
      .split(/\s+/u)
      .map((token) => token.replace(/^\.\//u, ''));
    const required = [
      'TZ=UTC',
      'node',
      'test/run-jest.js',
      '--silent',
      '--runInBand',
      '--runTestsByPath',
    ];
    if (script === 'test:replacement-process-death')
      required.push('--detectOpenHandles');
    if (script === 'test:native')
      required.unshift('WHARFIE_RUN_NATIVE_EXTERNALS=1');
    const paths = bases.map((base) => `test/${base}.test.js`);
    const expected = new Set([...required, ...paths]);
    for (const token of tokens)
      if (!expected.delete(token))
        report(
          file,
          line(script),
          'suite-selector',
          `${script}: unexpected ${token}`,
        );
    for (const missing of expected)
      report(
        file,
        line(script),
        'suite-selector',
        `${script}: missing ${missing}`,
      );
    const node = tokens.indexOf('node');
    if (
      tokens[node + 1] !== 'test/run-jest.js' ||
      tokens.slice(0, node).some((token) => !token.includes('=')) ||
      tokens.slice(node + 1).some((token) => token.includes('='))
    )
      report(file, line(script), 'suite-command', script);
    for (const suite of paths)
      if (!files.has(suite)) report(file, line(script), 'suite-file', suite);
  }
  for (const [caller, source] of files) {
    if (
      caller !== file &&
      !/^(?:\.github\/workflows|\.rwx)\/.*\.ya?ml$/u.test(caller)
    )
      continue;
    let cwd = '';
    const commands = new Set();
    // These must run on the Node-blocked hosts, not just in the bridge job.
    const consumers = new Set([
      'sdk/rust/tests/consumer.py',
      'sdk/rust/tests/git_consumers_test.py',
      'sdk/rust/tests/git_consumers.py',
    ]);
    let nodeFree = false;
    let testedFixtures = false;
    for (const [i, row] of source.split('\n').entries()) {
      if (/^\s*#/u.test(row)) continue;
      const job = /^ {2}([\w-]+):/u.exec(row);
      if (job) nodeFree = job[1] === 'node-free';
      if (/^\s*-\s+(?:name|uses|run):/u.test(row)) cwd = '';
      const working = /^\s*working-directory:\s*['"]?([\w./-]+)/u.exec(row);
      if (working) cwd = working[1];
      for (const match of row.matchAll(/\bnpm run\s+([\w:-]+)/gu)) {
        commands.add(match[1]);
        if (!Object.hasOwn(scripts, match[1]))
          report(caller, i + 1, 'npm-script', match[1]);
      }
      for (const match of row.matchAll(
        /(?:^|[\s'"=])(?:\.\/)?((?:scripts|test|sdk|conformance|engines|experiments\/(?:rust|blood)-runtime)\/[\w./-]+\.(?:[cm][jt]s|[jt]sx?|py|sh|toml|rs|blood|go|mod|c|h|cc|cpp|hpp|sql|raw|json))\b/gu,
      )) {
        if (!files.has(match[1]))
          report(caller, i + 1, 'command-path', match[1]);
      }
      if (caller === '.github/workflows/ci.yml') {
        const python = /^\s*(?:-?\s*run:\s*)?python3 -B (\S+)/u.exec(row);
        if (nodeFree && python)
          consumers.delete(path.posix.join(cwd, python[1]));
        // Keep fixture defaults independent of SDK-wide feature unification.
        if (
          cwd === 'sdk/rust' &&
          /\bcargo\b.*--workspace\b/u.test(row) &&
          !/--exclude\s+resident-apps\b/u.test(row)
        )
          report(caller, i + 1, 'rust-selector', '--exclude resident-apps');
        if (/\bcargo\b.*(?:-p|--package)\s+resident-apps\b/u.test(row)) {
          const manifest =
            /--manifest-path\s+(\S+)/u.exec(row)?.[1] ?? 'Cargo.toml';
          if (path.posix.join(cwd, manifest) !== 'sdk/rust/Cargo.toml')
            report(caller, i + 1, 'rust-selector', 'sdk/rust/Cargo.toml');
          if (
            /\s(?:-F|--(?:all-features|no-default-features|features))\b/u.test(
              row,
            )
          )
            report(caller, i + 1, 'rust-selector', 'resident-apps defaults');
          if (
            nodeFree &&
            /\bcargo test\b.*--release\b.*--\s+--include-ignored\b/u.test(row)
          )
            testedFixtures = true;
        }
        if (/\bnode\s+--test\b/u.test(row)) {
          for (const match of row.matchAll(/\s([\w./*-]+\.mjs)\b/gu)) {
            const target = path.posix.join(cwd, match[1]);
            if (
              ![...files.keys()].some((file) => path.matchesGlob(file, target))
            )
              report(caller, i + 1, 'rust-selector', target);
          }
        }
      }
    }
    if (caller === '.github/workflows/ci.yml') {
      for (const missing of consumers) report(caller, 1, 'node-free', missing);
      if (!testedFixtures)
        report(caller, 1, 'node-free', 'resident-apps -- --include-ignored');
    }
    const gates =
      caller === '.github/workflows/ci.yml'
        ? [
            'lint',
            'typecheck',
            'test:coverage',
            'test:replacement-input',
            'test:replacement-process-death',
          ]
        : caller === '.rwx/push.yaml'
          ? ['lint', 'test', 'typecheck']
          : [];
    for (const command of gates)
      if (!commands.has(command))
        report(caller, 1, 'workflow-selector', command);
  }
}

/**
 * @param {Files} files - Git inventory.
 * @param {Report} report - Failure sink.
 */
function layout(files, report) {
  const required = [
    ...entries,
    ...testFiles,
    'bin/wharfie',
    'wharfie.app.js',
    'src/README.md',
    'src/cli/README.md',
    'src/cli/entry.js',
    'src/packaging/builds/actor-system.js',
    'src/packaging/builds/sea-build.js',
    'src/packaging/bundle/function-resource.js',
    'src/packaging/bundle/esbuild.js',
    'src/packaging/revision/native-adapters.js',
    'src/packaging/builds/assets/core-lmdb.package-lock.json',
    'src/execution/activities/worker.js',
    'src/execution/batch/types.d.ts',
    'packages/aws/package.json',
    'packages/aws/src/index.js',
    'test/types/lmdb-esm.d.ts',
    'test/storage/lmdb-open-choke-point.test.js',
    'test/recovery/ops-workflow-sigkill.test.js',
    'quarantine/aws-controller/src/deployment-controller.js',
    'test/quarantine/aws-controller/managed-namespaces.test.js',
    'test/deployment/managed-namespaces.test.js',
    'quarantine/unreferenced/src/promises.js',
    'quarantine/unreferenced/src/typedefs.js',
    'sdk/rust/apps/Cargo.toml',
    'sdk/rust/apps/identity.test.mjs',
    'sdk/rust/apps/src/bin/fixture-steady-file/main.rs',
    'conformance/v1/profiles.json',
    'conformance/v1/descriptor.schema.json',
    'conformance/v1/operator.schema.json',
    'conformance/v1/process.schema.json',
    'conformance/v1/timer-replay-01.json',
    'conformance/v1/vectors/canonical.raw',
    'scripts/layout/node-routing.js',
    'test/scripts/node-routing.test.js',
    'test/scripts/portable-contract.test.js',
    'docs/agents/node-review.md',
    '.github/workflows/portable-contract.yml',
    '.github/workflows/ci.yml',
    '.rwx/push.yaml',
  ];
  for (const file of required)
    if (!files.has(file)) report(file, 1, 'required-file', file);
  const paths = [...files.keys()];
  for (const root of [...roots, 'cli/packaged', 'packaging/bundle']) {
    if (
      !paths.some((p) => p.startsWith(`src/${root}/`) && /\.[cm]?js$/u.test(p))
    )
      report(`src/${root}`, 1, 'product-domain', root);
    if (
      !paths.some(
        (p) => p.startsWith(`test/${root}/`) && p.endsWith('.test.js'),
      )
    )
      report(`test/${root}`, 1, 'test-domain', root);
  }
  for (const file of paths) {
    const [tree, dir] = file.split('/');
    if (tree === 'conformance' && !/^conformance\/v[1-9]\d*\//u.test(file))
      report(file, 1, 'conformance-root', file);
    if (tree === 'engines' && !/^engines\/(?:blood|rust)\//u.test(file))
      report(file, 1, 'engine-root', file);
    if (
      portableTree.test(file) &&
      /(?:\/(?:target|vendor|node_modules|__pycache__|\.venv|downloads)\/|\/sqlite3\.[ch]$|\.(?:o|a|so|dylib|exe|wasm|whl|zip|tar|gz|xz|zst|pyc)$)/iu.test(
        file,
      )
    )
      report(file, 1, 'portable-output', file);
    if (
      tree === 'src' &&
      !entries.includes(file) &&
      file !== 'src/README.md' &&
      file !== 'src/cli/README.md'
    ) {
      if (
        !roots.includes(dir) ||
        !/^src\/[^/]+\/.+(?:\.[cm]?js|\.d\.[cm]?ts|\.json)$/u.test(file) ||
        file.startsWith('src/cli/app/') ||
        file.endsWith('.test.js')
      )
        report(file, 1, 'product-root', file);
    }
    if (
      tree === 'test' &&
      !testFiles.includes(file) &&
      (!testRoots.has(dir) ||
        file.startsWith('test/cli/app/') ||
        (file.endsWith('-crash-subprocess.test.js') && dir !== 'recovery'))
    )
      report(file, 1, 'test-location', file);
    if (
      tree === 'quarantine' &&
      !/^quarantine\/(?:aws-controller|unreferenced)\/src\//u.test(file)
    )
      report(file, 1, 'quarantine-root', file);
    if (
      file.startsWith('experiments/rust-runtime/apps/') ||
      file.startsWith('sdk/rust/apps/src/bin/steady-file/')
    )
      report(file, 1, 'rust-root', file);
  }
}

// Hubs being split retain even the anchors with no in-repository callers.
const published = new Map([
  [
    'docs/guides/cli-reference.md',
    `cli-and-runtime-reference run-from-source create-an-app
    inspect-the-app-manifest run-a-local-activity serve-local-mcp-tools start-a-durable-workflow
    run-a-schedule-now limit-one-workflow-activity run-a-packaged-workflow-in-the-foreground
    deliver-the-current-workflow-signal run-a-local-resident pause-drain-and-switch-revisions
    supervise-one-packaged-worker bind-a-macos-login-worker manage-a-linux-service
    inspect-runs-and-output retire-an-unknown-workflow-outcome reconcile-an-uncertain-effect
    package-the-app prepare-package-inputs reset-era-migration-summary
    try-the-experimental-deployment-lifecycle confirm-cloud-data-loss manifest-and-packaging-limits`,
  ],
  [
    'docs/guides/rust-applications.md',
    `write-an-application-in-rust choose-a-host write-the-program
    keep-a-lookup-out-of-the-execution-ledger set-defaults-for-your-app write-application-state
    start-a-workflow-on-a-schedule-or-webhook queue-a-job-from-rust
    restrict-standalone-execution-and-repeat-interrupted-steps declare-activity-settings
    run-a-pinned-external-tool handle-interruptions use-an-idempotency-key-in-another-system
    know-the-outcomes limits check-that-a-result-fits try-the-example package-and-resume-the-example
    run-it-without-node serve-local-mcp-tools measure-calls-locally name-and-describe-tools
    limit-concurrent-calls share-state-between-tool-calls queue-a-job-or-start-the-same-executable
    choose-public-failures-and-client-context add-rust-to-a-javascript-application test-your-program`,
  ],
  [
    'docs/guides/rust-operations.md',
    `operate-a-node-free-rust-application stores-from-earlier-builds
    choose-how-to-run-work inspect-local-mcp-usage follow-a-workflow-started-by-mcp cancel-a-run
    operate-schedules-and-webhooks wait-for-full-wake-on-macos webhook-delivery
    check-health-and-find-a-run find-a-schedule-that-keeps-failing configure-activity-settings
    install-external-tools-and-sign-in install-a-linux-service generate-and-manage-the-unit-yourself
    run-at-login-on-macos generate-and-manage-the-job-yourself operate-runtime-jobs
    runtime-jobs-across-revisions prune-old-runs upgrade-or-roll-back back-up-and-restore-one-application
    recover-a-stopped-coordinator protect-writers-and-settle-unknown-outcomes`,
  ],
  [
    'src/cli/README.md',
    `cli recover-a-local-coordinator inspect-logs-and-workflow-output cloud-deployment linux-services`,
  ],
]);

/**
 * @param {Files} files - Git inventory.
 * @param {Report} report - Failure sink.
 */
function redirects(files, report) {
  const file = 'docs/site/edge-router.js';
  const source = files.get(file) ?? '';
  if (
    !source.includes(
      'https://github.com/wharfie/wharfie/blob/master/docs/guides/',
    )
  )
    report(file, 1, 'guide-base', 'docs/guides/');
  for (const [route, target] of [
    ['install', 'installation.md'],
    ['quickstart', 'recipient-preview.md'],
    ['project-structure', 'application-structure.md'],
  ]) {
    const branch = [
      ...source.matchAll(
        /if\s*\(([^{}]+)\)\s*\{\s*guide\s*=\s*['"]([^'"]+)['"]/gu,
      ),
    ].find((m) => m[2] === target);
    const routes = new Set(
      [...(branch?.[1] ?? '').matchAll(/uri\s*===\s*['"]([^'"]+)['"]/gu)].map(
        (m) => m[1],
      ),
    );
    for (const suffix of ['', '/', '.html']) {
      if (
        !routes.has(`/${route}${suffix}`) ||
        !files.has(`docs/guides/${target}`)
      )
        report(
          file,
          source.slice(0, branch?.index ?? 0).split('\n').length,
          'guide-redirect',
          `/${route}${suffix} → ${target}`,
        );
    }
  }
}

/**
 * @param {Files} files - Current Markdown pages and tracked targets.
 * @param {Report} report - Failure sink.
 * @returns {Map<string,Set<string>>} IDs by page.
 */
export function links(files, report) {
  /** @type {Map<string,Set<string>>} */
  const anchors = new Map();
  const links = [];
  for (const [file, text] of files) {
    if (!file.endsWith('.md') || history.test(file)) continue;
    const ids = new Set();
    anchors.set(file, ids);
    let fence = '';
    for (const [i, row] of text.split('\n').entries()) {
      const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(row)?.[1];
      if (marker && !fence) fence = marker;
      else if (fence) {
        if (marker?.startsWith(fence) && row.trim() === marker) fence = '';
        continue;
      }
      const heading = /^ {0,3}#{1,6}\s+(.+)$/u.exec(row)?.[1];
      if (heading) {
        const slug = heading
          .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
          .replace(/\s+#+\s*$/u, '')
          .trim()
          .toLowerCase()
          .replace(/[^\p{L}\p{M}\p{N}_ -]/gu, '')
          .replaceAll(' ', '-');
        let id = slug;
        for (let n = 1; ids.has(id); n++) id = `${slug}-${n}`;
        ids.add(id);
      }
      const prose = row.replace(/`[^`]*`/gu, '');
      for (const match of prose.matchAll(
        /<a\s+(?:id|name)=["']([^"']+)["']/giu,
      ))
        ids.add(match[1]);
      for (const match of prose.matchAll(
        /(?:\]\(\s*|^\s*\[[^\]]+\]:\s*|\bhref=["'])<?([^\s)>"']+)/gu,
      )) {
        if (!/^(?:[a-z]+:|\/\/)/iu.test(match[1]))
          links.push({ file, line: i + 1, href: match[1] });
      }
    }
  }
  for (const { file, line, href } of links) {
    try {
      const [name, hash] = href.split('#');
      const relative = decodeURIComponent(name.split('?')[0]);
      const target = relative
        ? path.posix
            .join(
              relative.startsWith('/') ? '.' : path.posix.dirname(file),
              relative,
            )
            .replace(/\/$/u, '')
        : file;
      if (
        !files.has(target) &&
        target !== '.' &&
        ![...files.keys()].some((key) => key.startsWith(`${target}/`))
      )
        report(file, line, 'broken-link', href);
      else if (
        hash &&
        anchors.has(target) &&
        !anchors.get(target)?.has(decodeURIComponent(hash))
      )
        report(file, line, 'broken-fragment', href);
    } catch {
      report(file, line, 'invalid-link', href);
    }
  }
  return anchors;
}

// Dated logs and retired design documents describe old trees. Do not exempt
// current guides, ADRs, or a whole caller just because it has a negative test.
const history =
  /^(?:llm\/(?:checkpoints\/\d{4}-\d{2}-\d{2}-|design\/)|llm_artifacts\/)/u;
const retired =
  /\b(?:src\/\s*(?:core|cli\/\s*app)|test\/\s*(?:db|runtime|cli\/\s*app|cli\/\s*cmds\/\s*ops-workflow-sigkill\.test\.js)|experiments\/\s*rust-runtime\/\s*(?:\{,)?apps|sdk\/\s*rust\/\s*apps\/\s*src\/\s*bin\/\s*steady-file)(?=\/|[^\w.-]|$)/giu;
const domainPath = new RegExp(
  `\\b(?:src|test)/\\s*(?:${roots.join('|')}|recovery)/(?:\\s*[\\w-]+/)*\\s*[\\w.-]+\\.(?:[cm]?js|d\\.ts)\\b`,
  'giu',
);
const codeCaller = /\.(?:py|sh|rs|mjs|ya?ml|blood|go|c|h|cc|cpp|hpp)$/u;

/**
 * Include paths in fixture strings, escaped regular expressions, argv arrays,
 * shell, Path components in Python and Rust join chains.
 * @param {Files} files - Git inventory.
 * @param {Report} report - Failure sink.
 */
export function references(files, report) {
  for (const [file, text] of files) {
    if (
      !text ||
      history.test(file) ||
      file === 'scripts/layout/paths.js' ||
      file === 'test/scripts/check-layout.test.js'
    )
      continue;
    if (
      !/(?:src|test|experiments|sdk|scripts|conformance|engines|CARGO_BIN_EXE_)/iu.test(
        text,
      )
    )
      continue;
    const normalized = text
      .replace(/\\+\//gu, '/')
      .replaceAll('\\\\', '/')
      .replace(
        /['"`]\s*(?:,|\/|\)\s*\.join\()\s*['"`]/gu,
        (s) => '/' + s.replace(/[^\n]/gu, ''),
      )
      .replace(/['"`]\s*\+\s*['"`]/gu, (s) => s.replace(/[^\n]/gu, ''));
    for (const pattern of [retired, domainPath]) {
      let last = 0;
      let line = 1;
      for (const match of normalized.matchAll(pattern)) {
        const target = match[0].replace(/\s/gu, '');
        if (
          pattern === domainPath &&
          (files.has(target) || /^(?:src|test)\/cli\/app\//u.test(target))
        )
          continue;
        line += normalized.slice(last, match.index).split('\n').length - 1;
        last = match.index;
        const prefix = normalized.slice(
          normalized.lastIndexOf('\n', last) + 1,
          last,
        );
        // Authored entrypoints are relative to the example app, not this repo.
        if (
          /(?:^|[,{ \t])['"]?(?:main|entrypoint|path)['"]?\s*:\s*['"`]\.\/$/u.test(
            prefix,
          )
        )
          continue;
        if (
          /\b(?:not\.to(?:Contain|Match|Equal|Be)|doesNotMatch|notEqual)\([^;]*$/u.test(
            prefix,
          )
        )
          continue;
        if (
          file === 'scripts/package-verification.js' &&
          ((prefix.endsWith("!packedPath.startsWith('") &&
            normalized.startsWith("src/core/')", last)) ||
            /^src\/core\/(?:lib\/(?:aws\/athena|duckdb)|resources\/aws\/athena-workgroup\.js)(?=['"/])/u.test(
              normalized.slice(last),
            ))
        )
          continue;
        if (
          file.endsWith('.md') &&
          /(?:github\.com\/wharfie\/wharfie\/(?:blob|tree)\/[a-f0-9]{7,40}\/$|^\d{4}-\d\d-\d\d\s+`?[a-f0-9]{7,40}\b)/u.test(
            prefix,
          )
        )
          continue;
        report(
          file,
          line,
          pattern === retired ? 'stale-path' : 'missing-path',
          target,
        );
      }
    }
    const caller = codeCaller.test(file);
    if (caller || /\.(?:[cm][jt]s|[jt]sx?|json)$/u.test(file)) {
      for (const [i, row] of text.split('\n').entries()) {
        for (const match of row.matchAll(
          /\b((?:test\/scripts|scripts|engines|conformance)\/[\w./-]+\.(?:[cm][jt]s|[jt]sx?|sh|py|rs|go|blood|c|h|cc|cpp|hpp|sql|raw|json))\b/gu,
        )) {
          if (!caller && !match[1].endsWith('.json')) continue;
          if (!files.has(match[1]))
            report(file, i + 1, 'caller-path', match[1]);
        }
        if (
          /\bCARGO_BIN_EXE_steady-file\b/u.test(row) &&
          file.startsWith('sdk/rust/apps/')
        )
          report(file, i + 1, 'rust-binary', 'fixture-steady-file');
      }
    }
  }
}

/**
 * @param {Files} files - Git inventory.
 * @param {string} root - Checkout root.
 * @param {Report} report - Failure sink.
 */
export function checkPaths(files, root, report) {
  layout(files, report);
  programs(files, root, report);
  selectors(files, report);
  references(files, report);
  const anchors = links(files, report);
  redirects(files, report);
  for (const [file, ids] of published) {
    if (!files.has(file)) report(file, 1, 'published-guide', file);
    else
      for (const id of ids.split(/\s+/u))
        if (!anchors.get(file)?.has(id))
          report(file, 1, 'published-anchor', id);
  }
}
