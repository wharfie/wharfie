# Mechanical move sheet

Companion to the [cutover plan](agent-reorg.md). These are destinations at
**M**, before the extractions. On `05b1d391` the rules cover **432 `src/`
and 548 `test/` files**, including non-JS assets. Expand against the actual
freeze tree, review the delta, then use those exact pairs for the move and
the independent inventory checks. Keep this document as a historical map.

## Rules for the integrator

Read each `text path-map` fence in order. Match complete, case-sensitive,
repo-relative paths. Brace lists expand first. `*` stays within a segment;
trailing `**` includes the entire subtree. **First match wins**: several
broad rules deliberately follow exceptions. A trailing destination slash
keeps the basename, or the entire relative suffix after `**`. `(keep)`
means no rename. Even unchanged paths may need reference repairs.

Every expansion must claim a file. Reject uncovered sources/tests, duplicate
outputs (including case or Unicode aliases), symlinks replacing ordinary
files, changed modes and ignored outputs. `src/core/README.md` is the sole
documentation retirement: fold its useful description into `src/README.md`
and retire its exact compiler exclusion. The two unused private helpers move
as-is for verification, separately from AWS evidence. No JS deletion.

## Product and evidence

```text path-map
src/{app.js,app.d.ts,single-node-deployment.js,single-node-deployment.d.ts,README.md,cli/README.md,cli/entry.js} => (keep)
src/core/README.md => (retire-doc)
src/core/lib/{promises,typedefs}.js => quarantine/unreferenced/src/
# Old controller, excluding all six still-reachable deployment modules
src/core/runtime/deployment-aws-*.js => quarantine/aws-controller/src/
src/core/runtime/deployment-{artifact-stage,artifact-stager,control-bucket,control-store,control-table,controller,head,inspection,plan,resource-binding,resource-graph,service-health,service-health-contract,service-health-s3}.js => quarantine/aws-controller/src/
# Formats and identities
src/core/runtime/{activity-attempt,activity-constraints,activity-protocol,activity-transport-diagnostic,app-manifest,application-revision,artifact-record,build-target,canonical-order,content-id,execution-payload,json-value,logical-id,manifest-security,mcp-input-schema,native-entrypoint,package-input-receipt,schedule-definition,workflow-definition,workload-definition,workload-progress}.js => src/contracts/
src/core/resources/builds/lib/{activity-environment,core-runtime-dependency-asset,frozen-dependency-closure-plan,function-asset,resolve-externals}.js => src/contracts/assets/
# Process and installed-host adapters
src/core/lib/{lmdb-module,module-namespace,node-sea,version}.js => src/host/
src/core/lib/config/local-app-storage-context.js => src/host/
src/core/lib/aws/base.js => src/host/aws-base.js
src/core/resources/builds/lib/{app-manifest-asset,revision-runtime-assets}.js => src/host/embedded/
src/core/runtime/{aws-provider-module,bounded-process,core-runtime-dependencies,host-build-target,linux-abstract-operation-lock,local-app-storage,package-input-helpers,packaged-app-storage,packaged-artifact}.js => src/host/
src/core/runtime/operator/{json-document-file,json-document-stdin,terminal-safe-json}.js => src/host/json/
# Storage primitives
src/core/lib/{id,paths}.js => src/storage/
src/core/lib/config/{db,local-payload-identity}.js => src/storage/
src/core/lib/db/{base,lmdb-holder-lock,lmdb-volume,utils}.js => src/storage/
src/core/lib/db/adapters/*.js => src/storage/adapters/
src/core/lib/payload-store/*.js => src/storage/payloads/
src/core/runtime/{local-service-session,local-store-host}.js => src/storage/
# Durable state and execution
src/core/lib/ledger/*.js => src/ledger/records/
src/core/lib/db/tables/{coordinator-authority,coordinator-quiescence-barrier,dynamodb-coordinator-authority,execution-ledger,ledger-service-lifecycle,local-application-activation,local-schedule-handoff,run-now-index,schedule-control,schedule-run-now}.js => src/ledger/
src/core/runtime/{dynamodb-coordinator-authority-topology,dynamodb-coordinator-authority-topology-provider,execution-ledger-history-inventory}.js => src/ledger/
src/core/lib/db/tables/{application-state,application-state-authority,application-state-readiness}.js => src/ledger/destinations/
src/core/runtime/effects/application-state.js => src/ledger/destinations/application-state-effect.js
src/core/runtime/application-state-*.js => src/application-state/
src/core/runtime/{cold-checkpoint,cold-checkpoint-history}.js => src/application-state/
src/core/lib/batch/* => src/execution/batch/
src/core/lib/code-execution/*.js => src/execution/activities/
src/core/resources/builds/function.js => src/execution/activities/
src/core/runtime/effects/builtin-catalog.js => src/execution/
src/core/runtime/{activity-log-sink,activity-worker-guard,app-runs,durable-workflow-host,effect-contention,local-writer-fence,managed-effect,managed-effect-successor,manifest-schedule-binding,manual-ledger-run,workflow-ledger-continuation,workflow-ledger-run}.js => src/execution/
# Services, deployment and shared operator
src/core/runtime/services/mcp-server.js => src/operator/
src/core/runtime/services/ledger-service-command.js => src/cli/packaged/
src/core/runtime/services/{systemd-*,local-application-systemd-activation}.js => src/service/systemd/
src/core/runtime/services/*.js => src/service/
src/core/runtime/durable-activity-host.js => src/service/
src/core/runtime/operator/{execution-ledger-store,local-owner-command}.js => src/service/
src/core/runtime/resident-replacement-input.js => src/service/
src/core/lib/replacement-input-store/local.js => src/service/replacement-input-store-local.js
src/core/runtime/trusted-nodes/*.js => src/service/trusted-nodes/
src/core/runtime/providers/** => src/deployment/providers/
src/core/runtime/single-node-*.js => src/deployment/
src/core/runtime/deployment-{openssh-transport,profile,provider-scope,revision,ssh-host-key,ssh-identity}.js => src/deployment/
src/core/runtime/operator/*.js => src/operator/
# Lower-level bundler used by sealed source attempts and by packaging
src/core/resources/builds/{build-resource,function-resource}.js => src/packaging/bundle/
src/core/resources/builds/lib/{install-deps,frozen-dependency-closure,locked-tarball,private-build-file}.js => src/packaging/bundle/
src/core/resources/*.js => src/packaging/bundle/resources/
src/core/actors/lib/secret.js => src/packaging/bundle/resources/
src/core/actors/typedefs.js => src/packaging/bundle/resources/
src/core/lib/{esbuild,json-diff,env-paths}.js => src/packaging/bundle/
src/core/lib/db/state/store.js => src/packaging/bundle/resources/state-store.js
src/core/lib/db/tables/state.js => src/packaging/bundle/resources/state-table.js
# Authoring, compiler and final executable
src/cli/app/package-inputs/*.js => src/packaging/inputs/
src/cli/app/{compile-application-revision,load-app,load-durable-execution,native-adapters,native-app,native-executable,native-inputs}.js => src/packaging/revision/
src/cli/app/*.js => src/packaging/application/
src/core/resources/builds/{actor-system,build-resource-group,core-runtime-dependencies,macos-binary-signature,node-binary,sea-build}.js => src/packaging/builds/
src/core/resources/builds/assets/core-lmdb.package-lock.json => src/packaging/builds/assets/
src/core/resources/builds/lib/*.js => src/packaging/builds/lib/
src/core/lib/cmd.js => src/packaging/builds/
# CLI hosts
src/cli/cmds/** => (keep)
src/cli/output/basic.js => (keep)
src/core/resources/builds/packaged-app-entry.js => src/cli/packaged/
src/core/resources/builds/actor-system-cli/** => src/cli/packaged/
```

## Tests, including fixtures

```text path-map
test/runtime/deployment-aws-*.test.js => test/quarantine/aws-controller/
test/runtime/deployment-{artifact-stage,artifact-stager,control-bucket,control-store,control-table,controller,head,plan,provider-contract,resource-binding,resource-graph,service-health,service-health-s3}.test.js => test/quarantine/aws-controller/
test/runtime/fixtures/{deployment-aws-host-activation,deployment-aws-host-activation-persistence-child,deployment-aws-host-settled-storage,iam-retries}.js => test/quarantine/aws-controller/fixtures/
# Cross-domain process death
test/runtime/*-crash-subprocess.test.js => test/recovery/
test/runtime/{managed-effect-settlement-crash.test,managed-effect-settlement-crash-child,reconstructed-resident-work-crossing.test}.js => test/recovery/
test/cli/cmds/ops-workflow-sigkill.test.js => test/recovery/
# Contracts, host and storage
test/runtime/{activity-attempt,activity-protocol,app-manifest-v4-schedules,execution-payload,identity-spine,schedule-definition,workflow-definition,workload-definition}.test.js => test/contracts/
test/runtime/resources/{manifest-security,resolve-externals}.test.js => test/contracts/
test/runtime/services/activity-json-values.test.js => test/contracts/
test/runtime/{aws-provider-module,aws-provider-seal,bounded-process,core-runtime-dependencies,host-build-target,local-app-storage,package-input-helpers,packaged-artifact}.test.js => test/host/
test/runtime/lib/node-sea-bundle.test.js => test/host/
test/runtime/resources/revision-runtime-assets.test.js => test/host/
test/runtime/operator/json-document-*.test.js => test/host/
test/db/state/state-store-adapter-selection.test.js => test/packaging/bundle/
test/db/contract/*.test.js => test/storage/
test/db/*.test.js => test/storage/
test/runtime/{local-service-session,local-store-host,local-store-host-cli,local-store-single-holder,payload-store-local,payload-store-replicated}.test.js => test/storage/
test/runtime/lib/paths.test.js => test/storage/
# Operator and service exceptions before the ledger glob
test/runtime/execution-ledger-{activity-log-command,history-command,operator,owner-cancel,run-output-command,workflow-operator}.test.js => test/operator/
test/runtime/{durable-operation-receipt,durable-run-command,durable-workflow-run-command,durable-workflow-signal-command,durable-workflow-start-command,execution-timing,local-admission-command,operator-status,resident-activity-command,systemd-user-service-command}.test.js => test/operator/
test/runtime/operator/*.test.js => test/operator/
test/runtime/services/mcp-server.test.js => test/operator/
test/runtime/{durable-activity-host-preflight,durable-host-application-state-readiness,durable-host-component-frame-forwarding,execution-ledger-store,local-owner-command,replacement-input-store-local,resident-replacement-input,trusted-node,trusted-node-fencing,trusted-node-hardening,unify-db-config}.test.js => test/service/
# Ledger, application state, execution
test/runtime/execution-ledger*.test.js => test/ledger/
test/runtime/{application-state-authority-handoff,application-state-coordinator-authority,application-state-effect,coordinator-authority,coordinator-quiescence-barrier,dynamodb-coordinator-authority-protocol,dynamodb-coordinator-authority-topology,dynamodb-coordinator-authority-topology-provider,ledger-service-lifecycle,local-application-activation,managed-effect-successor-contract,schedule-control,schedule-occurrence,schedule-workflow-admission-cutover,workflow-execution-contract,workload-health}.test.js => test/ledger/
test/runtime/{application-state-*,cold-checkpoint}.test.js => test/application-state/
test/runtime/{activity-helper,activity-log-sink,batch-file-store,batch-outbox,durable-workflow-host,local-writer-fence,managed-effect,managed-effect-successor-lifecycle,manifest-schedule-binding,manual-ledger-run,native-activity,native-json,resumable-batch,resumable-batch-activity,workflow-ledger-continuation,workflow-ledger-run}.test.js => test/execution/
test/runtime/services/{activity-worker-boot,runner-worker-edge-cases,source-external-revision,worker-lifecycle-isolation,worker-sandbox-cache-security}.test.js => test/execution/
test/runtime/resources/function-{activity-attempt,config,managed-effect-transport}.test.js => test/execution/
test/cli/app/native-{cli,activity-adapter}.test.js => test/execution/
# Deployment, CLI, service and packaging
test/runtime/fixtures/single-node-status-fixture.js => test/deployment/fixtures/
test/runtime/{deployment-*,single-node-*,managed-namespaces}.test.js => test/deployment/
test/runtime/providers/** => test/deployment/providers/
test/runtime/services/{actor-system-cli-*,ledger-service-command}.test.js => test/cli/packaged/
test/cli/cmds/** => (keep)
test/cli/{docs-command-surface,docs-site-edge-router,docs-site-package,docs-site-verification,entry,entry-main-async,entry-provider-boundary,entry-stdin}.test.js => (keep)
test/runtime/services/{systemd-*,local-application-systemd-activation}.test.js => test/service/systemd/
test/runtime/services/*.test.js => test/service/
test/runtime/aws-provider-embedding.test.js => test/packaging/bundle/
test/runtime/lib/cmd.test.js => test/packaging/
test/runtime/resources/*.test.js => test/packaging/
test/cli/app/*.test.js => test/packaging/
test/{app-api.test.js,ci-jest.js,ci-jest.test.js,run-jest.js,run-jest.test.js} => (keep)
test/fixtures/** => (keep)
test/helpers/** => (keep)
test/scripts/** => (keep)
test/systemd/** => (keep)
test/types/** => (keep)
```

At M keep `managed-namespaces.test.js` whole as the one named cross-model
suite. In the same PR, move its third case (managed keys versus business
keys) to `test/quarantine/aws-controller/managed-namespaces.test.js`.
Retain all assertions against the real active key constructors. Keep its
first two cases in `test/deployment/`. Map cases individually for this split
and the manager, ledger, operator and documentation suite splits.

## Outside these two trees

Default to the same path. The Rust fixture workspace move, script helper
extractions, task guides and new checks are explicit changes after M in the
[execution plan](agent-reorg.md). Record their old and new paths and all
additions in the freeze manifest. `packages/aws/`, `bin/wharfie`, public
examples, the extensionless launcher path, script entry points, deployment
evidence and workflow filenames stay at their published locations.
