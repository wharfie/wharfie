import { nodeRoute } from '../../scripts/layout/node-routing.js';

const test = 'test/recovery/ops-workflow-sigkill.test.js';
const title = 'blocks an interrupted attempt instead of starting twice';
const maintenance = `Node-Behavior: maintenance
Node-Reason: Reopen lost the retained start before deciding recovery.
Node-Guarantee: PROJECT.md :: An interrupted unsafe invocation blocks.
Node-Regression: ${test} :: ${title}
Node-Owner: runtime
Node-Release: Repair on reopen; no persisted format change.`;
const adapter = `Node-Behavior: adapter-only
Node-Reason: Buffer partial reads in the existing transport.
Node-Evidence: The fragmented-frame probe emits identical frames and no ledger operations.`;

/** @param {string[]} paths @param {string} body */
function route(paths, body) {
  return nodeRoute(paths, body, new Set(['PROJECT.md']), () => title);
}

describe('Node orchestration review', () => {
  it.each(['ledger', 'storage', 'application-state', 'execution', 'service'])(
    'refuses an unlabeled feature or adapter shortcut in %s',
    (domain) => {
      const change = [`src/${domain}/scheduler.js`];
      expect(() => route(change, 'Add retry scheduling')).toThrow(/Behavior/);
      expect(() => route(change, adapter)).toThrow(/Frozen/);
      expect(route([...change, test], maintenance)).toBe('maintenance');
    },
  );

  it.each(['contracts', 'operator', 'host', 'cli', 'packaging', 'deployment'])(
    'routes shared %s code by behavior, not a label or directory',
    (domain) => {
      const change = [`src/${domain}/shared.js`];
      expect(() => route(change, 'adapter-only')).toThrow(/Behavior/);
      expect(() => route(change, 'Node-Behavior: feature')).toThrow(/engines/);
      expect(route([...change, test], maintenance)).toBe('maintenance');
      expect(route(change, adapter)).toBe('adapter-only');
    },
  );

  it('requires evidence even inside the worker adapter seam', () => {
    const paths = ['src/execution/activities/native-activity-wire.js'];
    expect(route(paths, adapter)).toBe('adapter-only');
    expect(() => route(paths, adapter.split('Node-Evidence')[0])).toThrow(
      /Evidence/,
    );
    expect(() => route(paths, `${adapter}\nNode-Behavior: feature`)).toThrow(
      /Duplicate/,
    );
    expect(() => route([...paths, 'src/service/'], adapter)).toThrow(/Frozen/);
  });

  it('requires an existing guarantee, regression and release attribution', () => {
    const paths = ['src/', test];
    expect(() => route(paths.slice(0, 1), maintenance)).toThrow(/regression/);
    expect(() => route(paths, maintenance.replace(title, 'invented'))).toThrow(
      /regression/,
    );
    expect(() =>
      route(paths, maintenance.replace('PROJECT.md', 'docs/new.md')),
    ).toThrow(/pre-existing/);
    for (const key of ['Owner', 'Release', 'Reason'])
      expect(() =>
        route(paths, maintenance.replace(`Node-${key}`, 'omitted')),
      ).toThrow(`Node-${key}`);
  });

  it('includes code outside src and leaves documentation alone', () => {
    expect(() => route(['sdk/js/index.ts'], '')).toThrow(/Behavior/);
    expect(() => route(['scripts/helper.js'], 'Node-Behavior: feature')).toThrow(
      /engines/,
    );
    expect(route(['PROJECT.md'], '')).toContain('outside');
  });
});
