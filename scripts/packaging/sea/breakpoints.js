export const SEA_CRASH_EFFECT_ID = 'persist-portable-state';
export const SEA_CRASH_ADAPTER_BREAKPOINT = Object.freeze({
  sourceSuffix: 'src/core/runtime/effects/builtin-catalog.js',
  anchor: 'assertOptionalAbortSignal(input.signal);',
});
export const SEA_CRASH_DESTINATION_WRITE_BREAKPOINT = Object.freeze({
  sourceSuffix: 'src/core/lib/db/tables/application-state.js',
  anchor: 'const identity = await assertStoreIdentity(input.storeId);',
  occurrence: 1,
});
export const SEA_CRASH_DESTINATION_TRANSACTION_BREAKPOINT = Object.freeze({
  sourceSuffix: 'src/core/lib/db/tables/application-state.js',
  // This condition occurs only in the fresh put-if-absent transaction. It
  // excludes store initialization, authority adoption, and reconciliation's
  // negative closure, so one successor delivery exposes one business write.
  anchor: 'resolutionAbsentCondition(input.destinationEffectId),',
  occurrence: 1,
});
export const SEA_ACTIVITY_DISPATCH_BREAKPOINT = Object.freeze({
  sourceSuffix: 'src/core/runtime/durable-activity-host.js',
  anchor: 'return await invokeManifestActivityAttemptWithStart({',
});
export const SEA_WORKFLOW_CLAIMED_BREAKPOINT = Object.freeze({
  sourceSuffix: 'src/core/runtime/workflow-ledger-run.js',
  // The exact claim result is authoritative; no STARTED request exists yet.
  anchor: 'let startRequest = {',
});
export const SEA_WORKFLOW_DISPATCH_BREAKPOINT = Object.freeze({
  sourceSuffix: 'src/core/runtime/durable-workflow-host.js',
  // STARTED is durably readable before this authored-activity handoff.
  anchor: 'await invokeManifestActivityAttemptWithStart({',
});
export const SEA_WORKFLOW_EVIDENCE_RETURNED_BREAKPOINT = Object.freeze({
  sourceSuffix: 'src/core/runtime/workflow-ledger-run.js',
  // A complete component transcript is in host memory, but the workflow
  // terminal transition has not published or referenced it yet.
  anchor: 'let terminalCursor = cursorGuard(started.workflowCursor);',
});
export const SEA_WORKFLOW_TERMINAL_COMMITTED_BREAKPOINT = Object.freeze({
  sourceSuffix: 'src/core/runtime/workflow-ledger-run.js',
  // The compound terminal and its verified readback are complete; the
  // resident loop cannot observe or claim the successor until this returns.
  anchor: 'return outcomeFromCurrent(current, { dispatched: true });',
});
export const SEA_WORKFLOW_RECOVERY_RETURNED_BREAKPOINT = Object.freeze({
  sourceSuffix: 'src/core/runtime/operator/execution-ledger-operator.js',
  // The mutating service has closed and relinquished ownership; the public
  // command has not yet constructed or emitted its redacted response.
  anchor: 'createExecutionLedgerRecoveryOperatorView(',
});
export const SEA_WORKFLOW_RECONCILIATION_RETURNED_BREAKPOINT = Object.freeze({
  sourceSuffix: 'src/core/runtime/operator/execution-ledger-operator.js',
  // The mutating service has closed and relinquished ownership; the public
  // command has not yet constructed or emitted its redacted response.
  anchor: 'createExecutionLedgerReconciliationOperatorView(',
});
export const SEA_APP_CLI_DISPATCH_BREAKPOINT = Object.freeze({
  sourceSuffix: 'src/core/resources/builds/packaged-app-entry.js',
  anchor: 'await runDeveloperCli(developerCliModule, {',
});
export const SEA_EFFECT_RESOLUTION_WRITE_BREAKPOINT = Object.freeze({
  sourceSuffix: 'src/core/lib/db/tables/application-state.js',
  anchor: 'receiptAbsentCondition(input.destinationEffectId),',
});
export const SEA_EFFECT_DESTINATION_RESOLVED_BREAKPOINT = Object.freeze({
  sourceSuffix: 'src/core/runtime/operator/execution-ledger-operator.js',
  anchor: 'let resolution;',
});
export const SEA_EFFECT_EVIDENCE_PUBLISHED_BREAKPOINT = Object.freeze({
  sourceSuffix: 'src/core/lib/db/tables/execution-ledger.js',
  anchor: 'const reconciliation = {',
  // The first reconciliation object belongs to the dedicated successor
  // lifecycle. This matrix verifies ordinary effect reconciliation.
  occurrence: 2,
});
export const SEA_EFFECT_LEDGER_RECONCILED_BREAKPOINT = Object.freeze({
  sourceSuffix: 'src/core/runtime/operator/execution-ledger-operator.js',
  anchor: 'const current = await options.ledger.rebuildRun(options.runId);',
});
export const SEA_CRASH_CASES = Object.freeze([
  {
    boundary: 'request-payload-published',
    label: 'managed-effect request payload publication',
    breakpoint: {
      sourceSuffix: 'src/core/lib/db/tables/execution-ledger.js',
      anchor:
        "const requestDigest = createTransitionRequestDigest('effect-requested', {",
      occurrence: 2,
    },
    runVersion: 3,
    effectBefore: null,
    effectVersionBefore: null,
    effectAfter: null,
    effectVersionAfter: null,
    recoveryAction: 'marked-started-uncertain',
    managedAction: null,
    adapterEntries: 0,
    destinationState: false,
    orphanPayloadsBefore: 1,
    orphanPayloadsAfter: 1,
    eventEffects: [],
  },
  {
    boundary: 'request-transaction-committed',
    label: 'managed-effect request transaction',
    breakpoint: {
      sourceSuffix: 'src/core/runtime/managed-effect.js',
      anchor: 'if (!delivery) {',
    },
    runVersion: 4,
    effectBefore: 'PENDING',
    effectVersionBefore: 1,
    effectAfter: 'CANCELLED',
    effectVersionAfter: 2,
    recoveryAction: 'settled-managed-effect-set',
    managedAction: 'cancelled-before-start',
    adapterEntries: 0,
    destinationState: false,
    orphanPayloadsBefore: 0,
    orphanPayloadsAfter: 0,
    eventEffects: [{ effectId: SEA_CRASH_EFFECT_ID, status: 'CANCELLED' }],
  },
  {
    boundary: 'start-transaction-committed',
    label: 'managed-effect start transaction',
    breakpoint: {
      sourceSuffix: 'src/core/runtime/managed-effect.js',
      anchor: 'const result = await adapter.execute({',
    },
    runVersion: 5,
    effectBefore: 'STARTED',
    effectVersionBefore: 2,
    effectAfter: 'UNCERTAIN',
    effectVersionAfter: 3,
    recoveryAction: 'settled-managed-effect-set',
    managedAction: 'outcome-uncertain',
    adapterEntries: 0,
    destinationState: false,
    orphanPayloadsBefore: 0,
    orphanPayloadsAfter: 0,
    eventEffects: [{ effectId: SEA_CRASH_EFFECT_ID, status: 'UNCERTAIN' }],
  },
  {
    boundary: 'destination-transaction-committed',
    label: 'application-state destination transaction',
    breakpoint: {
      sourceSuffix: 'src/core/runtime/effects/builtin-catalog.js',
      anchor: 'return createApplicationStateOutcomeFromReceipt(receipt);',
    },
    runVersion: 5,
    effectBefore: 'STARTED',
    effectVersionBefore: 2,
    effectAfter: 'COMPLETED',
    effectVersionAfter: 3,
    recoveryAction: 'settled-managed-effect-set',
    managedAction: 'outcome-recovered',
    adapterEntries: 1,
    destinationState: true,
    orphanPayloadsBefore: 0,
    orphanPayloadsAfter: 0,
    eventEffects: [{ effectId: SEA_CRASH_EFFECT_ID, status: 'COMPLETED' }],
  },
  {
    boundary: 'outcome-payload-published',
    label: 'managed-effect outcome payload publication',
    breakpoint: {
      sourceSuffix: 'src/core/lib/db/tables/execution-ledger.js',
      anchor: 'const eventType = candidateOutcome.ok',
    },
    runVersion: 5,
    effectBefore: 'STARTED',
    effectVersionBefore: 2,
    effectAfter: 'COMPLETED',
    effectVersionAfter: 3,
    recoveryAction: 'settled-managed-effect-set',
    managedAction: 'outcome-recovered',
    adapterEntries: 1,
    destinationState: true,
    orphanPayloadsBefore: 1,
    orphanPayloadsAfter: 0,
    eventEffects: [{ effectId: SEA_CRASH_EFFECT_ID, status: 'COMPLETED' }],
  },
  {
    boundary: 'outcome-ledger-committed',
    label: 'managed-effect outcome transaction',
    breakpoint: {
      sourceSuffix: 'src/core/runtime/managed-effect.js',
      anchor: 'const terminal = await readDelivery();',
    },
    runVersion: 6,
    effectBefore: 'COMPLETED',
    effectVersionBefore: 3,
    effectAfter: 'COMPLETED',
    effectVersionAfter: 3,
    recoveryAction: 'marked-started-uncertain',
    managedAction: null,
    adapterEntries: 1,
    destinationState: true,
    orphanPayloadsBefore: 0,
    orphanPayloadsAfter: 0,
    eventEffects: [],
  },
  {
    boundary: 'host-effect-response-accepted',
    label: 'host effect response before worker delivery',
    breakpoint: {
      sourceSuffix: 'src/core/lib/code-execution/worker.js',
      anchor: 'attempt.effectRequests.delete(effectId);',
      occurrence: 1,
    },
    runVersion: 6,
    effectBefore: 'COMPLETED',
    effectVersionBefore: 3,
    effectAfter: 'COMPLETED',
    effectVersionAfter: 3,
    recoveryAction: 'marked-started-uncertain',
    managedAction: null,
    adapterEntries: 1,
    destinationState: true,
    orphanPayloadsBefore: 0,
    orphanPayloadsAfter: 0,
    eventEffects: [],
  },
  {
    boundary: 'user-continuation-fsynced',
    label: 'authored user continuation after effect delivery',
    breakpoint: null,
    runVersion: 6,
    effectBefore: 'COMPLETED',
    effectVersionBefore: 3,
    effectAfter: 'COMPLETED',
    effectVersionAfter: 3,
    recoveryAction: 'marked-started-uncertain',
    managedAction: null,
    adapterEntries: 1,
    destinationState: true,
    orphanPayloadsBefore: 0,
    orphanPayloadsAfter: 0,
    eventEffects: [],
  },
]);
export const SEA_MIXED_SETTLEMENT_CRASH_CASES = Object.freeze([
  {
    boundary: 'recovered-outcome-published',
    label: 'mixed-effect recovered outcome payload publication',
    breakpoint: {
      sourceSuffix: 'src/core/lib/db/tables/execution-ledger.js',
      anchor: 'const digestDecisions = prepared.map((item) => ({',
    },
    settledAtBoundary: false,
  },
  {
    boundary: 'compound-transaction-committed',
    label: 'mixed-effect compound settlement transaction',
    breakpoint: {
      sourceSuffix: 'src/core/lib/db/tables/execution-ledger.js',
      // appendOrReplay's post-commit read, after the two creation paths.
      anchor: 'const next = await readVerifiedRun(',
      occurrence: 3,
    },
    settledAtBoundary: true,
  },
  {
    boundary: 'recovery-helper-returned',
    label: 'mixed-effect recovery helper return before operator readback',
    breakpoint: {
      sourceSuffix: 'src/core/runtime/operator/execution-ledger-operator.js',
      // This unique guard runs after ordinary mixed-effect recovery and
      // application-state cleanup, but before the operator readback.
      anchor: 'if (!recovery) {',
    },
    settledAtBoundary: true,
  },
]);
export const SEA_EFFECT_RECONCILIATION_CRASH_CASES = Object.freeze([
  {
    effectId: '02-resolution-before-ledger',
    reconciliationId: 'sea-resolution-before-ledger',
    label: 'effect destination resolution before ledger reconciliation',
    breakpoint: SEA_EFFECT_DESTINATION_RESOLVED_BREAKPOINT,
    ledgerCommittedAtBoundary: false,
  },
  {
    effectId: '03-payload-before-ledger',
    reconciliationId: 'sea-payload-before-ledger',
    label: 'effect evidence payload publication before ledger append',
    breakpoint: SEA_EFFECT_EVIDENCE_PUBLISHED_BREAKPOINT,
    payloadPublishedAtBoundary: true,
    ledgerCommittedAtBoundary: false,
  },
  {
    effectId: '04-ledger-before-response',
    reconciliationId: 'sea-ledger-before-response',
    label: 'effect ledger reconciliation before operator response',
    breakpoint: SEA_EFFECT_LEDGER_RECONCILED_BREAKPOINT,
    ledgerCommittedAtBoundary: true,
  },
]);
export const SEA_SUCCESSOR_CRASH_CASES = Object.freeze([
  {
    boundary: 'successor-target-request-published',
    label: 'successor target-request payload publication',
    breakpoint: {
      sourceSuffix: 'src/core/lib/db/tables/execution-ledger.js',
      // This is the first statement after the immutable target request is
      // published and before the atomic source/target transaction is built.
      anchor: 'const sourceSequence = state.head.sequence + 1;',
    },
    adapterEntries: 0,
    applicationStateWrites: 0,
    authorizationCommitted: false,
    target: null,
    destinationApplied: false,
    orphanPayloads: 1,
  },
  {
    boundary: 'successor-authorization-committed',
    label: 'atomic successor authorization and target creation',
    breakpoint: {
      sourceSuffix: 'src/core/lib/db/tables/execution-ledger.js',
      // The cross-partition transaction has returned; the following readback
      // has not yet influenced control flow or authorized adapter entry.
      anchor: 'const [acceptedSource, acceptedTarget] = await Promise.all([',
    },
    adapterEntries: 0,
    applicationStateWrites: 0,
    authorizationCommitted: true,
    target: {
      run: 'RUNNING',
      invocation: 'RUNNABLE',
      attempt: null,
      effect: null,
      events: ['effect-successor-run-created'],
    },
    destinationApplied: false,
    orphanPayloads: 0,
  },
  {
    boundary: 'successor-atomic-start-committed',
    label: 'atomic successor start before adapter entry',
    breakpoint: {
      sourceSuffix: 'src/core/runtime/managed-effect-successor.js',
      anchor: 'if (!started.dispatchAuthorized) {',
    },
    adapterEntries: 0,
    applicationStateWrites: 0,
    authorizationCommitted: true,
    target: {
      run: 'RUNNING',
      invocation: 'RUNNING',
      attempt: 'STARTED',
      effect: 'STARTED',
      events: ['effect-successor-run-created', 'effect-successor-started'],
    },
    destinationApplied: false,
    orphanPayloads: 0,
  },
  {
    boundary: 'successor-destination-committed',
    label: 'successor destination transaction before terminal publication',
    breakpoint: {
      sourceSuffix: 'src/core/runtime/effects/builtin-catalog.js',
      anchor: 'return createApplicationStateOutcomeFromReceipt(receipt);',
    },
    adapterEntries: 1,
    applicationStateWrites: 1,
    authorizationCommitted: true,
    target: {
      run: 'RUNNING',
      invocation: 'RUNNING',
      attempt: 'STARTED',
      effect: 'STARTED',
      events: ['effect-successor-run-created', 'effect-successor-started'],
    },
    destinationApplied: true,
    orphanPayloads: 0,
  },
  {
    boundary: 'successor-terminal-payloads-published',
    label: 'successor terminal payload publication before ledger append',
    breakpoint: {
      sourceSuffix: 'src/core/lib/db/tables/execution-ledger.js',
      // This dedicated digest declaration runs after both outcome and terminal
      // evidence payloads have been published, but before any receipt read or
      // ledger append. Its transition-specific name keeps the source-map
      // boundary stable as unrelated transitions are added to this module.
      anchor:
        'const successorTerminalRequestDigest = createTransitionRequestDigest(',
    },
    adapterEntries: 1,
    applicationStateWrites: 1,
    authorizationCommitted: true,
    target: {
      run: 'RUNNING',
      invocation: 'RUNNING',
      attempt: 'STARTED',
      effect: 'STARTED',
      events: ['effect-successor-run-created', 'effect-successor-started'],
    },
    destinationApplied: true,
    orphanPayloads: 2,
  },
  {
    boundary: 'successor-atomic-terminal-committed',
    label: 'atomic successor terminal before operator response',
    breakpoint: {
      sourceSuffix: 'src/core/runtime/operator/execution-ledger-operator.js',
      // The first occurrence is retained-target replay. Fresh execution reaches
      // this second read only after executeManagedEffectSuccessorRun returns.
      anchor: 'const sourceView = await ledger.rebuildRun(current.run.runId);',
      occurrence: 2,
    },
    adapterEntries: 1,
    applicationStateWrites: 1,
    authorizationCommitted: true,
    target: {
      run: 'COMPLETED',
      invocation: 'COMPLETED',
      attempt: 'COMPLETED',
      effect: 'COMPLETED',
      events: [
        'effect-successor-run-created',
        'effect-successor-started',
        'effect-successor-terminal',
      ],
    },
    destinationApplied: true,
    preexistingBusiness: true,
    orphanPayloads: 0,
  },
]);
