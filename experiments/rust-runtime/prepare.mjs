import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';
import { loadApp } from '../../src/cli/app/load-app.js';
import { prepareApplicationRevision } from '../../src/cli/app/compile-application-revision.js';
import { createWorkflowPlanId } from '../../src/core/lib/ledger/workflow-execution-contract.js';
import { getApplicationRevisionId } from '../../src/core/runtime/application-revision.js';
import { compareCanonicalStrings } from '../../src/core/runtime/canonical-order.js';
import { sha256Base64Url } from '../../src/core/runtime/content-id.js';

const out = process.env.OUT_DIR;
const version = (await readFile('../../.nvmrc', 'utf8')).trim();
assert.equal(process.versions.node, version, 'Use the Node version in .nvmrc');

// Bind the experimental interpreter and bridge as behavior assets. A binary
// built against different code must not silently resume this run.
const assets = {
  bridge: resolve('worker.mjs'),
  prepare: resolve('prepare.mjs'),
  build: resolve('build.rs'),
  lock: resolve('Cargo.lock'),
  cargo: resolve('Cargo.toml'),
  node: resolve('../../.nvmrc'),
  main: resolve('src/main.rs'),
  worker: resolve('src/worker.rs'),
  resident: resolve('resident/src/lib.rs'),
  'resident-cargo': resolve('resident/Cargo.toml'),
  host: resolve('resident/src/host.rs'),
  operator: resolve('resident/src/operator.rs'),
  scheduler: resolve('resident/src/scheduler.rs'),
  transcript: resolve('resident/src/transcript.rs'),
  ledger: resolve('resident/src/ledger.rs'),
  queue: resolve('resident/src/ledger/queue.rs'),
  signals: resolve('resident/src/ledger/signals.rs'),
  effects: resolve('resident/src/ledger/effects.rs'),
  destination: resolve('resident/src/ledger/destination.rs'),
  reconcile: resolve('resident/src/ledger/reconcile.rs'),
  image: resolve('src/node_image.rs'),
};

// Resolve the public authoring API to this checkout while loading the app
// definition, even when the example belongs to a separate npm workspace.
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@wharfie/wharfie/app') {
      return {
        shortCircuit: true,
        url: new URL('../../src/app.js', import.meta.url).href,
      };
    }
    return next(specifier, context);
  },
});
const loaded = await loadApp({ dir: process.argv[2] }).finally(() =>
  hook.deregister(),
);
const app = await prepareApplicationRevision({ ...loaded, assets });
try {
  const {
    app: { id: appId },
    activities = {},
    workflows = {},
    cli,
    targets,
  } = app.manifest;
  assert.ok(
    !targets ||
      targets.some(
        (target) =>
          target.nodeVersion === version &&
          target.platform === process.platform &&
          target.architecture === process.arch,
      ),
    `Build on a declared ${appId} target`,
  );
  for (const key of ['schedules', 'webhooks']) {
    assert.ok(
      !Object.hasOwn(app.manifest, key),
      `${appId}: the Rust resident does not support ${key}`,
    );
  }
  const modules = new Set([cli.entrypoint.path]);
  for (const [id, activity] of Object.entries(activities)) {
    assert.ok(
      activity.uncertainty === undefined,
      `Activity ${id}: the Rust resident does not support uncertainty policies`,
    );
    assert.ok(
      activity.externalPackages === undefined,
      `Activity ${id}: the Rust resident does not support externalPackages`,
    );
    modules.add(activity.entrypoint.path);
  }
  for (const [workflowId, definition] of Object.entries(workflows)) {
    for (const step of definition.steps) {
      if (step.kind === 'timer' || step.kind === 'signal') continue;
      assert.equal(
        step.kind,
        'activity',
        `${workflowId}: unsupported ${step.kind} step`,
      );
      assert.ok(
        step.timeoutMs === undefined,
        `Workflow ${workflowId}, step ${step.id}: the Rust resident does not support timeoutMs`,
      );
    }
  }
  // Static import specifiers let esbuild resolve JS/TS from the sealed tree.
  // Defer module evaluation until the corresponding CLI or activity runs.
  const loaders = [...modules].map(
    (path) =>
      `[${JSON.stringify(path)}]: () => import(${JSON.stringify(join(app.appDir, path))})`,
  );
  const result = await build({
    stdin: {
      contents: `const WHARFIE_MODULES = {${loaders.join(',')}};\n${await readFile(app.assets.bridge, 'utf8')}`,
      resolveDir: process.cwd(),
      sourcefile: 'worker.mjs',
    },
    alias: { '@wharfie/wharfie/app': resolve('../../src/app.js') },
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    minify: true,
    bundle: true,
    write: false,
  });
  await app.verifyRuntime();
  // The runtime source lock excludes node_modules. Bind the actual bundled
  // code, including dependencies, before injecting revision-dependent IDs.
  const [bundle] = result.outputFiles;
  const { contract, inputs } = app.revision;
  const revisionId = getApplicationRevisionId({
    contract,
    inputs: {
      ...inputs,
      assets: [
        ...inputs.assets,
        {
          name: 'worker-bundle',
          digest: {
            algorithm: 'sha256',
            value: sha256Base64Url(bundle.contents),
          },
        },
      ].sort((a, b) => compareCanonicalStrings(a.name, b.name)),
    },
  });
  const plans = Object.create(null);
  for (const [workflowId, definition] of Object.entries(workflows)) {
    const planId = createWorkflowPlanId({
      schemaVersion: 1,
      kind: 'workflowPlan',
      appId,
      revisionId,
      workflowId,
      definition,
    });
    plans[workflowId] = { planId, steps: definition.steps };
  }
  const metadata = JSON.stringify({
    appId,
    revisionId,
    cli,
    activities,
    plans,
  });
  await writeFile(
    join(out, 'worker.cjs'),
    `const WHARFIE_APP = JSON.parse(${JSON.stringify(metadata)});\n${bundle.text}`,
  );
  await writeFile(join(out, 'revision'), revisionId);
  console.log(`cargo:rustc-cfg=wharfie_app="${appId}"`);
  console.log(`cargo:rustc-env=WHARFIE_APP_ID=${appId}`);
  if (process.env.CARGO_FEATURE_BUNDLED_NODE) {
    const image = await readFile(process.execPath);
    const digest = createHash('sha256').update(image).digest('hex');
    console.log(`cargo:rustc-env=WHARFIE_NODE_DIGEST=${digest}`);
    console.log(`cargo:rustc-env=WHARFIE_NODE_SIZE=${image.length}`);
    await writeFile(join(out, 'node.gz'), gzipSync(image));
  } else {
    console.log(`cargo:rustc-env=WHARFIE_DEV_NODE=${process.execPath}`);
  }
} finally {
  await app.cleanup();
}
