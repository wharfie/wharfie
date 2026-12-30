import { checkDependencies } from '../../scripts/layout/dependencies.js';

/** @param {Record<string,string>} tree */
function graph(tree) {
  /** @type {string[]} */
  const failures = [];
  checkDependencies(
    new Map(Object.entries(tree)),
    (file, line, rule, target) => {
      failures.push(`${file}:${line} ${rule} ${target}`);
    },
  );
  return failures;
}

const alias = `
  function getWharfiePublicAppEntrypoint() {
    const url = import.meta.url;
    return fileURLToPath(new URL('../../app.js', url));
  }
  const options = { alias: { ['@wharfie/wharfie/app']: getWharfiePublicAppEntrypoint() } };
`;

describe('direct product edges', () => {
  it('keeps the two nested domains separate and the execution exception file-specific', () => {
    const tree = {
      'src/app.js': "import './execution/app-runs.js';",
      'src/execution/app-runs.js':
        "import '../packaging/bundle/function-resource.js';",
      'src/packaging/bundle/function-resource.js': alias,
      'src/packaging/application/build.js':
        "import '../bundle/function-resource.js';",
      'src/cli/packaged/index.js': "import 'commander';",
      'src/cli/entry.js': "import '../packaging/application/build.js';",
    };
    expect(graph(tree)).toEqual([]);
    expect(
      graph({
        ...tree,
        'src/execution/other.js': tree['src/execution/app-runs.js'],
        'src/packaging/bundle/a.js': "export * from '../application/build.js';",
        'src/cli/packaged/b.js':
          "import '../../packaging/application/build.js';",
        'src/cli/c.js': "import './packaged/index.js';",
        'src/operator/o.js': "import '../cli/entry.js';",
      }),
    ).toEqual([
      expect.stringContaining('other.js:1 dependency'),
      expect.stringContaining('a.js:1 dependency export'),
      expect.stringContaining('b.js:1 dependency'),
      expect.stringContaining('c.js:1 dependency'),
      expect.stringContaining('o.js:1 dependency'),
    ]);
  });

  it('resolves declarations for types without mistaking them for JS implementations', () => {
    const tree = {
      'src/app.d.ts': "export type { Progress } from './execution/types.js';",
      'src/execution/types.d.ts': 'export type Progress = number;',
    };
    expect(graph(tree)).toEqual([]);
    expect(
      graph({
        ...tree,
        'src/contracts/data.js':
          "/** @type {import('../execution/types.js').Progress} */ let a;",
        'src/host/other.d.ts':
          "export type Leak = import('../execution/types.js').Progress;",
        'src/execution/a.mjs': "import './types.js';",
        'src/execution/b.cjs': "require.resolve('./Types.js');",
      }),
    ).toEqual([
      expect.stringContaining('data.js:1 dependency type'),
      expect.stringContaining('other.d.ts:1 dependency type'),
      expect.stringContaining('a.mjs:1 untracked-or-wrong-case'),
      expect.stringContaining('b.cjs:1 untracked-or-wrong-case'),
    ]);
  });

  it('resolves computed loads and rejects unknown alternatives, shadowed constants and untracked outputs', () => {
    const errors = graph({
      'src/contracts/a.js': `
        const base = '../../quarantine';
        const file = 'old.js';
        const local = './ok.js';
        function load(local) { return import(local); }
        const other = path.join(import.meta.dirname, base, 'aws-controller','src', file);
        const later = () => import(pathToFileURL(other).href);
        const req = createRequire(import.meta.url);
        req.resolve('../' + 'host/b.js');
        import(flag ? local : input);
        import('./build/generated.js');
        import('commander');
        import('@wharfie/wharfie/app');
      `,
      'src/contracts/ok.js': '',
      'src/host/b.js': '',
      'src/app.js': '',
      'quarantine/aws-controller/src/old.js': '',
    });
    expect(errors).toEqual([
      expect.stringContaining(':5 unclassified-load'),
      expect.stringContaining(':7 dependency lazy-import → quarantine/'),
      expect.stringContaining(':9 dependency resolve → src/host/b.js'),
      expect.stringContaining(':10 unclassified-load'),
      expect.stringContaining(':11 untracked-or-wrong-case'),
      expect.stringContaining(':12 commander'),
      expect.stringContaining(':13 dependency import → src/app.js'),
    ]);
  });

  it('permits only source app lazy preparation and actual output aliases', () => {
    const tree = {
      'src/app.js': `const path = './packaging/revision/load-app.js'; export const load = () => import(path);`,
      'src/packaging/revision/load-app.js': '',
      'src/packaging/builds/sea-build.js': alias,
      'src/packaging/bundle/function-resource.js': alias,
    };
    expect(graph(tree)).toEqual([]);
    expect(
      graph({
        ...tree,
        'src/app.js': `await import('./packaging/revision/load-app.js');`,
        'src/packaging/builds/sea-build.js': `${alias}\nimport '../../app.js';`,
        'src/packaging/bundle/function-resource.js': alias
          .replace('alias:', 'other:')
          .replace("['@wharfie/wharfie/app']", 'unrelated'),
      }),
    ).toEqual([
      expect.stringContaining('app.js:1 dependency'),
      expect.stringContaining('dependency import → src/app.js'),
      expect.stringContaining('program-input app-alias'),
    ]);
  });

  it('distinguishes an eager subcycle inside lazy and type cycles', () => {
    const errors = graph({
      'src/ledger/a.js': "export * from './b.js';",
      'src/ledger/b.js':
        "import('./a.js'); const load = () => import('./c.js');",
      'src/ledger/c.js':
        "import './b.js'; /** @typedef {import('./d.js').D} D */",
      'src/ledger/d.js': "import './a.js';",
    });
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('eager-cycle import → src/ledger/a.js'),
        expect.stringContaining('lazy-cycle lazy-import → src/ledger/c.js'),
        expect.stringContaining('type-cycle type → src/ledger/d.js'),
      ]),
    );
  });

  it('requires the local boundary proof and rejects an extra load even in a loader', () => {
    const file = 'src/host/module-namespace.js';
    const code =
      'async function load(url) { return import(moduleNamespaceUrl(url.href)); }';
    const proof = {
      'test/packaging/then-export-loading.test.js':
        "it('checks file URLs', run);",
    };
    expect(graph({ [file]: code, ...proof })).toEqual([]);
    expect(graph({ [file]: code })).toEqual([
      expect.stringContaining('boundary-test'),
    ]);
    expect(graph({ [file]: `${code}\nimport(input);`, ...proof })).toEqual([
      expect.stringContaining('unclassified-load'),
    ]);
  });
});
