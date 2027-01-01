import { readFileSync } from 'node:fs';
import { nodeRoute } from '../../scripts/layout/node-routing.js';

const suite = 'test/ledger/execution-ledger-transaction-fences.test.js';
const title =
  'log append fences the original STARTED assignment independently of the new coordinator';
const quote =
  'Only the current fenced attempt can commit Wharfie-managed state.';
const charter = readFileSync(
  new URL('../../PROJECT.md', import.meta.url),
  'utf8',
);
const source = `it('${title}', () => { expect(append(stale)).toBe(false); });`;
const maintenance = `Node-Behavior: maintenance
Node-Reason: Log writes lost the original attempt fence on takeover.
Node-Guarantee: PROJECT.md :: ${quote}
Node-Regression: ${suite} :: ${title}
Node-Owner: ledger
Node-Release: Restore the fence on existing installs; no format change.`;
const adapter = `Node-Behavior: adapter-only
Node-Reason: Forward developer stdio to the same native CLI.
Node-Evidence: The native CLI probe compares argv, directory and streams before admission.`;
const guard = `Node-Behavior: guardrails
Node-Reason: Introduce Node review routing and independent portable contract checks.
Node-Evidence: Routing tests cover frozen paths, maintenance and transport. The diff changes no Node runtime or package entry point.`;

/** @param {string[]} paths @param {string} body @param {string} [head] @param {string} [base] */
function route(paths, body, head = source, base = '') {
  const files = new Map([
    ['PROJECT.md', charter],
    [suite, base],
  ]);
  return nodeRoute(
    paths,
    body,
    (file) => files.get(file),
    (file) => (file === suite ? head : undefined),
  );
}

describe('Node orchestration review', () => {
  it.each(['ledger', 'storage', 'application-state', 'execution', 'service'])(
    'refuses an unlabeled feature or adapter shortcut in %s',
    (domain) => {
      const change = [`src/${domain}/scheduler.js`];
      expect(() => route(change, 'Add retry scheduling')).toThrow(/Behavior/);
      expect(() => route(change, adapter)).toThrow(/Frozen/);
      expect(route([...change, suite], maintenance)).toBe('maintenance');
    },
  );

  it.each(['contracts', 'operator', 'host', 'cli', 'packaging', 'deployment'])(
    'routes shared %s code by behavior, not a label or directory',
    (domain) => {
      const change = [`src/${domain}/shared.js`];
      expect(() => route(change, 'adapter-only')).toThrow(/Behavior/);
      expect(() => route(change, 'Node-Behavior: feature')).toThrow(/engines/);
      expect(route([...change, suite], maintenance)).toBe('maintenance');
      expect(route(change, adapter)).toBe('adapter-only');
    },
  );

  it('keeps retry, worker and settlement policy out of the adapter route', () => {
    for (const file of [
      'src/operator/operations/successor-retry.js',
      'src/execution/activities/native-activity-wire.js',
      'src/execution/activities/worker.js',
      'src/execution/activities/runner.worker.js',
    ]) {
      expect(() => route([file], adapter)).toThrow(/Frozen/);
      expect(route([file, suite], maintenance)).toBe('maintenance');
    }
  });

  it('requires evidence for pure transport and allows authoring and builds', () => {
    const paths = ['src/execution/activities/native-cli.js'];
    expect(route(paths, adapter)).toBe('adapter-only');
    expect(route(['src/operator/reserved-stdout.js'], adapter)).toBe(
      'adapter-only',
    );
    const build = ['src/app.js', 'src/packaging/revision/load-app.js'];
    expect(route(build, adapter)).toBe('adapter-only');
    expect(() => route(paths, adapter.split('Node-Evidence')[0])).toThrow(
      /Evidence/,
    );
    expect(() => route(paths, `${adapter}\nNode-Behavior: feature`)).toThrow(
      /Duplicate/,
    );
    expect(() => route([...paths, 'src/service/'], adapter)).toThrow(/Frozen/);
  });

  it('requires visible, unambiguous fields outside examples and comments', () => {
    const paths = ['src/ledger/execution-ledger.js', suite];
    for (const body of [
      `<!--\n${maintenance}\n-->`,
      `\`\`\`\`text\n\`\`\`\n${maintenance}\n\`\`\`\``,
      `~~~\n${maintenance}\n~~~`,
      `<pre>\n${maintenance}\n</pre>`,
      maintenance.replace('Node-Owner', '    Node-Owner'),
      maintenance.replace('ledger\n', '<!-- ledger -->\n'),
      `${maintenance} Node-Behavior: feature`,
      `${maintenance}\nNode-Evidence: conflicting route`,
    ])
      expect(() => route(paths, body)).toThrow(/visible|Unexpected/);
    const intro = '<!-- template -->\n```sh\nnpm test\n```\n';
    expect(route(paths, intro + maintenance.replaceAll('\n', '\r\n'))).toBe(
      'maintenance',
    );
  });

  it('requires an existing guarantee, regression and release attribution', () => {
    const paths = ['src/ledger/execution-ledger.js', suite];
    expect(() => route(paths.slice(0, 1), maintenance)).toThrow(/regression/);
    for (const invalid of [
      'TODO',
      'Only the current',
      'An invented rule about fencing.',
    ])
      expect(() => route(paths, maintenance.replace(quote, invalid))).toThrow(
        /pre-existing/,
      );
    expect(() =>
      route(paths, maintenance.replace('PROJECT.md', 'docs/new.md')),
    ).toThrow(/pre-existing/);
    for (const key of ['Owner', 'Release', 'Reason'])
      expect(() =>
        route(paths, maintenance.replace(`Node-${key}`, 'omitted')),
      ).toThrow(`Node-${key}`);
  });

  it('checks an exact, changed test body against real ledger suite source', () => {
    const paths = ['src/ledger/execution-ledger.js', suite];
    const url = new URL(`../../${suite}`, import.meta.url);
    const code = readFileSync(url, 'utf8');
    const before = code.replace("message: 'hello'", "message: 'old'");
    expect(route(paths, maintenance, code, before)).toBe('maintenance');
    for (const invalid of ['it', 'import', 'log append', 'invented'])
      expect(() =>
        route(paths, maintenance.replace(title, invalid), code),
      ).toThrow(/regression/);
    expect(() => route(paths, maintenance, code, code)).toThrow(/regression/);
  });

  it('rejects dormant, ambiguous and unchanged regression evidence', () => {
    const paths = ['src/ledger/execution-ledger.js', suite];
    for (const head of [
      '',
      `// ${source}`,
      JSON.stringify(source),
      source.replace('it(', 'test.skip('),
      `describe.skip('group', () => { ${source} });`,
      `describe.each(rows)('group', () => { ${source} });`,
      `${source}\ntest.only('other', () => run());`,
      `${source}\ndescribe.each(rows)('suite', () => { test.only('other', run); });`,
      `${source}\ndescribe('suite', () => { it.concurrent.only('other', run); });`,
      `${source}\ntest['only']('other', run);`,
      `${source}\nfdescribe.each(rows)('other', run);`,
      `function dormant() { ${source} }`,
      `it('${title}', () => { /* expect(append(stale)) */ });`,
      `${source}\n${source}`,
    ])
      expect(() => route(paths, maintenance, head)).toThrow(/regression/);
    for (const head of [
      `${source}\ntest('another case', () => run());`,
      source.replace('expect(', '/* only a comment */ expect('),
      source.replace('expect(', '\n   expect(  '),
    ])
      expect(() => route(paths, maintenance, head, source)).toThrow(
        /regression/,
      );
    const active = `describe('ledger', () => { ${source} });`;
    expect(route(paths, maintenance, active)).toBe('maintenance');
  });

  it('requires a changed case even when moving it to another suite', () => {
    const old = 'test/ledger/execution-ledger-coordinator-authority.test.js';
    const paths = ['src/ledger/execution-ledger.js', old, suite];
    const base = new Map([
      [old, source],
      ['PROJECT.md', charter],
    ]);
    /** @param {string} head */
    const check = (head) =>
      nodeRoute(
        paths,
        maintenance,
        (file) => base.get(file),
        (file) => (file === suite ? head : undefined),
      );
    expect(() => check(source)).toThrow(/regression/);
    expect(() => check(`describe('new', () => { ${source} });`)).toThrow(
      /regression/,
    );
    base.set(old, `describe.each(rows)('suite', (a) => { ${source} });`);
    expect(() => check(source)).toThrow(/regression/);
    base.set(old, source.replace('it(', 'test.each(rows)('));
    expect(() => check(source)).toThrow(/regression/);
    base.set(old, source.replace('it(', '(isRoot ? test.skip : test)('));
    expect(() => check(source)).toThrow(/regression/);
    base.set(old, source.replace('it(', 'testOnUnix('));
    expect(() => check(source)).toThrow(/regression/);
    expect(check(source.replace('stale', 'olderEpoch'))).toBe('maintenance');
  });

  it('checks the binding of a cited case and every enclosing suite', () => {
    const paths = ['src/ledger/execution-ledger.js', suite];
    const group = `describe('ledger', () => { ${source} });`;
    for (const head of [
      `const it = test.skip; ${source}`,
      `const { skip: it } = test; ${source}`,
      `import { xit as it } from '@jest/globals'; ${source}`,
      `import { it } from './shim.js'; ${source}`,
      `describe('outer', () => { const describe = xdescribe; ${group} });`,
      `it = test.skip; ${source}`,
      `${source} const focused = test.only; focused('other', run);`,
    ])
      expect(() => route(paths, maintenance, head)).toThrow(/regression/);
    const direct = `import { describe, it } from '@jest/globals'; ${group}`;
    expect(route(paths, maintenance, direct)).toBe('maintenance');
    const unrelated = `function helper(it) { return it; } ${source}`;
    expect(route(paths, maintenance, unrelated)).toBe('maintenance');
  });

  it.each([
    'it &&= test.skip;',
    '({ skip: it } = test);',
    "globalThis['it'] = test.skip;",
    'global.describe = xdescribe;',
    '[it] = [test.skip];',
  ])('rejects a global registration write: %s', (write) => {
    const paths = ['src/ledger/execution-ledger.js', suite];
    const head = `${write} describe('outer', () => { ${source} });`;
    expect(() => route(paths, maintenance, head)).toThrow(/reassign/);
  });

  it('allows assignments to unrelated local parameters', () => {
    const paths = ['src/ledger/execution-ledger.js', suite];
    const helper = 'function normalize(it) { it = it.trim(); return it; }';
    for (const prefix of ['', "import { it } from '@jest/globals';"])
      expect(route(paths, maintenance, `${prefix} ${helper} ${source}`)).toBe(
        'maintenance',
      );
  });

  it('rejects focus selected through literal aliases and destructuring', () => {
    const paths = ['src/ledger/execution-ledger.js', suite];
    for (const alias of [
      'const { only: run } = test;',
      'const { fit: run } = globalThis;',
      "const { test: { ['only']: run } } = global;",
      "import * as j from '@jest/globals'; const { fdescribe: run } = j;",
      'const run = fit;',
      "import { fit as run } from '@jest/globals';",
      "import { test as t } from '@jest/globals'; const run = t.only;",
      "import * as j from '@jest/globals'; const run = j.it.only;",
    ]) {
      const head = `${alias} run('other', () => check()); ${source}`;
      expect(() => route(paths, maintenance, head)).toThrow(/focused/);
    }
  });

  it('distinguishes a destructured focused suite from a local helper', () => {
    const paths = ['src/ledger/execution-ledger.js', suite];
    const group = `fdescribe.each([1])('other %i', n => { test('other', () => check(n)); });`;
    const head = `const { fdescribe } = globalThis; ${group} ${source}`;
    expect(() => route(paths, maintenance, head)).toThrow(/focused/);
    const helper = `function local({ fdescribe }) { ${group} } ${source}`;
    expect(route(paths, maintenance, helper)).toBe('maintenance');
  });

  it('ignores reflow commas without dropping sparse array elements', () => {
    const paths = ['src/ledger/execution-ledger.js', suite];
    const before = source.replace('stale', '\n  { keys: [stale,], },\n');
    const head = source.replace('stale', '{ keys: [stale] }');
    expect(() => route(paths, maintenance, head, before)).toThrow(/regression/);
    const sparse = head.replace('[stale]', '[stale,,]');
    expect(route(paths, maintenance, sparse, before)).toBe('maintenance');
  });

  it('preserves meaningful whitespace in regression inputs', () => {
    const paths = ['src/ledger/execution-ledger.js', suite];
    for (const input of ["'a b'", '`a b`', '/a b/u']) {
      const base = source.replace('stale', input);
      const head = base.replace('a b', 'a  b');
      expect(route(paths, maintenance, head, base)).toBe('maintenance');
    }
  });

  it('requires separate review for the guard, its workflow, tests and policy', () => {
    for (const file of [
      'scripts/layout/node-routing.js',
      '.github/workflows/portable-contract.yml',
      'test/scripts/node-routing.test.js',
      'docs/agents/node-review.md',
    ]) {
      expect(() => route([file], '')).toThrow(/Behavior/);
      expect(() => route([file], adapter)).toThrow(/guardrails/);
      expect(route([file], `## Guardrails\n\n${guard}`)).toBe('guardrails');
      expect(() => route([file, 'src/app.js'], guard)).toThrow(/Split/);
    }
    expect(() => route(['src/app.js'], guard)).toThrow(/Split/);
  });

  it('includes code outside src and leaves documentation alone', () => {
    expect(() => route(['sdk/js/index.ts'], '')).toThrow(/Behavior/);
    for (const ext of ['jsx', 'tsx'])
      expect(() => route([`examples/adapter.${ext}`], '')).toThrow(/Behavior/);
    expect(() =>
      route(['scripts/helper.js'], 'Node-Behavior: feature'),
    ).toThrow(/engines/);
    expect(route(['PROJECT.md'], '')).toContain('outside');
  });
});
