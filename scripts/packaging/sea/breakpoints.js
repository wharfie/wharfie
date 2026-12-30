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

/**
 * @typedef {Readonly<{sourceSuffix: string, anchor: string, occurrence?: number}>} SourceBreakpoint
 */

/**
 * Where a stop sits relative to the one operation it is meant to isolate.
 * `from` and `until` are single-line texts that bound a window inside the
 * enclosing function (its start and end when omitted). That window must hold
 * exactly one `operation` and no other occurrence of the anchor. This is a
 * check on source order; the scenarios still prove durable state at the stop.
 * @typedef {Readonly<{side: 'before' | 'after', operation: string, from?: string, until?: string}>} BreakpointPhase
 */

/**
 * `enclosingFunction` joins the named functions around the anchor, outermost
 * first. `total` counts the anchor as the inspector does: per line, comments
 * included. `intendedHits` lists the exact number of times one run may reach
 * the stop. It counts arrivals, not pauses: one expression can expose several
 * generated locations.
 * @typedef {Readonly<{id: string, breakpoint: SourceBreakpoint, enclosingFunction: string, total: number, phase: BreakpointPhase, intendedHits: Readonly<number[]>}>} BreakpointRecord
 */

/**
 * A stop still written out in another harness. `injected` text is added to the
 * installed copy by that harness, so the checked-in source must not contain it.
 * @typedef {Readonly<{id: string, harness: string, breakpoint: SourceBreakpoint, enclosingFunction?: string, total: number, phase?: BreakpointPhase, injected?: true, intendedHits: Readonly<number[]>}>} HarnessBreakpointRecord
 */

/**
 * @param {Readonly<Array<{boundary: string, breakpoint: SourceBreakpoint | null}>>} cases - Ordered crash cases.
 * @param {string} boundary - Case to select.
 * @returns {SourceBreakpoint} - That case's own breakpoint object.
 */
function caseBreakpoint(cases, boundary) {
  const breakpoint = cases.find(
    (item) => item.boundary === boundary,
  )?.breakpoint;
  if (!breakpoint) throw new Error(`No SEA breakpoint for case ${boundary}.`);
  return breakpoint;
}

/** @type {Readonly<BreakpointRecord[]>} */
export const SEA_BREAKPOINT_INVENTORY = Object.freeze([
  {
    id: 'guard/managed-effect-adapter',
    breakpoint: SEA_CRASH_ADAPTER_BREAKPOINT,
    enclosingFunction: 'createBuiltinManagedEffectCatalog > resolve > execute',
    total: 1,
    phase: {
      side: 'before',
      operation: 'const receipt = await table.putIfAbsent({',
      from: "'Application-state adapter input',",
    },
    intendedHits: [0, 1],
  },
  {
    id: 'guard/application-state-write',
    breakpoint: SEA_CRASH_DESTINATION_WRITE_BREAKPOINT,
    enclosingFunction: 'createApplicationStateTable > putIfAbsent',
    total: 2,
    phase: {
      side: 'before',
      operation: 'record: businessRecord,',
      from: "'application-state mutation input'",
    },
    intendedHits: [0],
  },
  {
    // The second occurrence records an already-present value's receipt.
    id: 'guard/application-state-insert-transaction',
    breakpoint: SEA_CRASH_DESTINATION_TRANSACTION_BREAKPOINT,
    enclosingFunction: 'createApplicationStateTable > putIfAbsent',
    total: 2,
    phase: {
      side: 'before',
      operation: 'record: businessRecord,',
      from: 'inserted: true,',
      until: 'inserted: false,',
    },
    intendedHits: [0, 1],
  },
  {
    id: 'guard/manual-activity-dispatch',
    breakpoint: SEA_ACTIVITY_DISPATCH_BREAKPOINT,
    enclosingFunction:
      'runResolvedDurableManifestActivity > prepareAttemptDispatch > executeAttempt',
    total: 1,
    phase: {
      side: 'before',
      operation: 'handleEffect: createBuiltinManagedEffectHandler({',
      from: 'const catalog = await createBuiltinManagedEffectCatalog({',
    },
    intendedHits: [0],
  },
  {
    id: 'guard/developer-cli-dispatch',
    breakpoint: SEA_APP_CLI_DISPATCH_BREAKPOINT,
    enclosingFunction: 'runPackagedApp',
    total: 1,
    phase: {
      side: 'before',
      operation: 'cliExportName: options.cliExportName,',
      from: '? await options.loadDeveloperCliModule()',
    },
    intendedHits: [0],
  },
  {
    id: 'guard/application-state-resolution-transaction',
    breakpoint: SEA_EFFECT_RESOLUTION_WRITE_BREAKPOINT,
    enclosingFunction:
      'createApplicationStateTable > resolvePutIfAbsentNotApplied',
    total: 1,
    phase: {
      side: 'before',
      operation: 'record: candidate,',
      from: 'propertyValue: business.record_digest,',
    },
    intendedHits: [0, 1],
  },
  {
    id: 'managed-effect/request-payload-published',
    breakpoint: caseBreakpoint(SEA_CRASH_CASES, 'request-payload-published'),
    enclosingFunction: 'createExecutionLedger > recordManagedEffectRequest',
    total: 2,
    phase: {
      side: 'before',
      operation: 'return await appendOrReplay({',
      from: "label: 'recordManagedEffectRequest.requestRef',",
    },
    intendedHits: [1],
  },
  {
    id: 'managed-effect/request-transaction-committed',
    breakpoint: caseBreakpoint(
      SEA_CRASH_CASES,
      'request-transaction-committed',
    ),
    enclosingFunction: 'executeManagedEffect',
    total: 1,
    phase: {
      side: 'after',
      operation: 'await ledger.recordManagedEffectRequest({',
      until: 'const retained = settledResult(delivery);',
    },
    intendedHits: [1],
  },
  {
    id: 'managed-effect/start-transaction-committed',
    breakpoint: caseBreakpoint(SEA_CRASH_CASES, 'start-transaction-committed'),
    enclosingFunction: 'executeManagedEffect',
    total: 1,
    phase: {
      side: 'after',
      operation: 'started = await ledger.markManagedEffectStarted({',
      until: 'outcome = deepFreezeJson(',
    },
    intendedHits: [1],
  },
  {
    id: 'managed-effect/destination-transaction-committed',
    breakpoint: caseBreakpoint(
      SEA_CRASH_CASES,
      'destination-transaction-committed',
    ),
    enclosingFunction: 'createBuiltinManagedEffectCatalog > resolve > execute',
    total: 1,
    phase: {
      side: 'after',
      operation: 'const receipt = await table.putIfAbsent({',
    },
    intendedHits: [1],
  },
  {
    id: 'managed-effect/outcome-payload-published',
    breakpoint: caseBreakpoint(SEA_CRASH_CASES, 'outcome-payload-published'),
    enclosingFunction: 'createExecutionLedger > commitManagedEffectOutcome',
    total: 1,
    phase: {
      side: 'before',
      operation: 'const result = await appendOrReplay({',
      from: "label: 'commitManagedEffectOutcome.outcomeRef',",
    },
    intendedHits: [1],
  },
  {
    id: 'managed-effect/outcome-ledger-committed',
    breakpoint: caseBreakpoint(SEA_CRASH_CASES, 'outcome-ledger-committed'),
    enclosingFunction: 'executeManagedEffect',
    total: 1,
    phase: {
      side: 'after',
      operation: 'await ledger.commitManagedEffectOutcome({',
      until: 'failures.push(commitError);',
    },
    intendedHits: [1],
  },
  {
    // The second occurrence drops a request whose handler failed.
    id: 'managed-effect/host-effect-response-accepted',
    breakpoint: caseBreakpoint(
      SEA_CRASH_CASES,
      'host-effect-response-accepted',
    ),
    enclosingFunction: 'beginActivityAttemptEffect',
    total: 2,
    phase: {
      side: 'before',
      operation: "kind: 'activity-attempt-host-frame',",
      from: 'const frame = attempt.transcript.acceptHostFrame(value);',
    },
    intendedHits: [1],
  },
  {
    id: 'mixed-settlement/recovered-outcome-published',
    breakpoint: caseBreakpoint(
      SEA_MIXED_SETTLEMENT_CRASH_CASES,
      'recovered-outcome-published',
    ),
    enclosingFunction:
      'createExecutionLedger > settleStoppedAttemptManagedEffects',
    total: 1,
    phase: {
      side: 'before',
      operation: 'await appendOrReplay({',
      from: 'label: `settleStoppedAttemptManagedEffects outcomeRef ${item.decision.effectId}`,',
    },
    intendedHits: [1],
  },
  {
    // Occurrences one and two belong to manual and workflow run creation.
    id: 'mixed-settlement/compound-transaction-committed',
    breakpoint: caseBreakpoint(
      SEA_MIXED_SETTLEMENT_CRASH_CASES,
      'compound-transaction-committed',
    ),
    enclosingFunction: 'createExecutionLedger > appendOrReplay',
    total: 3,
    phase: {
      side: 'after',
      operation: 'await appendTransition(input);',
      until: "'accepted run disappeared',",
    },
    intendedHits: [1],
  },
  {
    id: 'mixed-settlement/recovery-helper-returned',
    breakpoint: caseBreakpoint(
      SEA_MIXED_SETTLEMENT_CRASH_CASES,
      'recovery-helper-returned',
    ),
    enclosingFunction: 'recoverExecutionLedgerRun > handler',
    total: 1,
    phase: {
      side: 'after',
      operation:
        'recovery = await recoverStoppedManagedEffectsAtOperatorBoundary({',
      until: "throw new Error('Durable recovery returned no result.');",
    },
    intendedHits: [1],
  },
  {
    id: 'reconciliation/02-resolution-before-ledger',
    breakpoint: SEA_EFFECT_DESTINATION_RESOLVED_BREAKPOINT,
    enclosingFunction: 'reconcileUncertainManagedEffectAtOperatorBoundary',
    total: 1,
    phase: {
      side: 'before',
      operation: 'await options.ledger.reconcileUncertainManagedEffect({',
      from: 'const destination = await options.reconcileEffect({',
    },
    intendedHits: [1],
  },
  {
    // Occurrence one reconciles a successor; three, a manual attempt.
    id: 'reconciliation/03-payload-before-ledger',
    breakpoint: SEA_EFFECT_EVIDENCE_PUBLISHED_BREAKPOINT,
    enclosingFunction:
      'createExecutionLedger > reconcileUncertainManagedEffect',
    total: 3,
    phase: {
      side: 'before',
      operation: 'return await appendOrReplay({',
      from: "label: 'reconcileUncertainManagedEffect.evidenceRef',",
    },
    intendedHits: [1],
  },
  {
    id: 'reconciliation/04-ledger-before-response',
    breakpoint: SEA_EFFECT_LEDGER_RECONCILED_BREAKPOINT,
    enclosingFunction: 'reconcileUncertainManagedEffectAtOperatorBoundary',
    total: 1,
    phase: {
      side: 'after',
      operation: 'await options.ledger.reconcileUncertainManagedEffect({',
      until: 'status: result.effect.status,',
    },
    intendedHits: [1],
  },
  {
    id: 'successor/successor-target-request-published',
    breakpoint: caseBreakpoint(
      SEA_SUCCESSOR_CRASH_CASES,
      'successor-target-request-published',
    ),
    enclosingFunction:
      'createExecutionLedger > authorizeManagedEffectSuccessorRetry',
    total: 1,
    phase: {
      side: 'before',
      operation: 'await transactionWrite(',
      from: "label: 'authorizeManagedEffectSuccessorRetry.targetRequestRef',",
    },
    intendedHits: [1],
  },
  {
    id: 'successor/successor-authorization-committed',
    breakpoint: caseBreakpoint(
      SEA_SUCCESSOR_CRASH_CASES,
      'successor-authorization-committed',
    ),
    enclosingFunction:
      'createExecutionLedger > authorizeManagedEffectSuccessorRetry',
    total: 1,
    phase: {
      side: 'after',
      operation: 'await transactionWrite(',
      until:
        'const acceptedSourceInvocation = acceptedSource?.invocations.get(',
    },
    intendedHits: [1],
  },
  {
    id: 'successor/successor-atomic-start-committed',
    breakpoint: caseBreakpoint(
      SEA_SUCCESSOR_CRASH_CASES,
      'successor-atomic-start-committed',
    ),
    enclosingFunction: 'executeManagedEffectSuccessorRun',
    total: 1,
    phase: {
      side: 'after',
      operation:
        'started = await normalized.ledger.startManagedEffectSuccessor({',
      until: 'adapterOutcome = await adapter.execute({',
    },
    intendedHits: [1],
  },
  {
    id: 'successor/successor-destination-committed',
    breakpoint: caseBreakpoint(
      SEA_SUCCESSOR_CRASH_CASES,
      'successor-destination-committed',
    ),
    enclosingFunction: 'createBuiltinManagedEffectCatalog > resolve > execute',
    total: 1,
    phase: {
      side: 'after',
      operation: 'const receipt = await table.putIfAbsent({',
    },
    intendedHits: [1],
  },
  {
    id: 'successor/successor-terminal-payloads-published',
    breakpoint: caseBreakpoint(
      SEA_SUCCESSOR_CRASH_CASES,
      'successor-terminal-payloads-published',
    ),
    enclosingFunction:
      'createExecutionLedger > commitManagedEffectSuccessorOutcome',
    total: 1,
    phase: {
      side: 'before',
      operation: 'return await appendOrReplay({',
      from: "label: 'commitManagedEffectSuccessorOutcome.evidenceRef',",
    },
    intendedHits: [1],
  },
  {
    // Occurrence one replays a retained target without fresh execution.
    id: 'successor/successor-atomic-terminal-committed',
    breakpoint: caseBreakpoint(
      SEA_SUCCESSOR_CRASH_CASES,
      'successor-atomic-terminal-committed',
    ),
    enclosingFunction: 'retryExecutionLedgerEffect > handler',
    total: 2,
    phase: {
      side: 'after',
      operation: 'const execution = await executeManagedEffectSuccessorRun({',
      from: 'await assertManagedEffectSuccessorCatalogPreflight({',
      until:
        "'Managed-effect successor execution committed without verified source and target readbacks.',",
    },
    intendedHits: [1],
  },
  {
    id: 'workflow/claim-committed',
    breakpoint: SEA_WORKFLOW_CLAIMED_BREAKPOINT,
    enclosingFunction: 'runWorkflowLedgerActivity',
    total: 1,
    phase: {
      side: 'before',
      operation:
        'started = await options.ledger.markWorkflowActivityStarted(startRequest);',
      from: "phase: 'shutdown-after-claim',",
    },
    intendedHits: [1],
  },
  {
    // Also counts dispatches while another workflow stop is the target.
    id: 'workflow/start-committed',
    breakpoint: SEA_WORKFLOW_DISPATCH_BREAKPOINT,
    enclosingFunction:
      'runPersistedDurableManifestWorkflowActivity > executeAttempt',
    total: 1,
    phase: {
      side: 'before',
      operation: 'execution: binding.execution,',
    },
    intendedHits: [0, 1],
  },
  {
    id: 'workflow/terminal-evidence-returned',
    breakpoint: SEA_WORKFLOW_EVIDENCE_RETURNED_BREAKPOINT,
    enclosingFunction: 'runWorkflowLedgerActivity',
    total: 1,
    phase: {
      side: 'before',
      operation:
        'await options.ledger.commitVerifiedWorkflowActivityTerminal({',
      from: 'evidence = await options.executeAttempt(started.startFrame, {',
    },
    intendedHits: [1],
  },
  {
    id: 'workflow/terminal-committed',
    breakpoint: SEA_WORKFLOW_TERMINAL_COMMITTED_BREAKPOINT,
    enclosingFunction: 'runWorkflowLedgerActivity',
    total: 1,
    phase: {
      side: 'after',
      operation:
        'await options.ledger.commitVerifiedWorkflowActivityTerminal({',
      until: 'terminalErrors.push(error);',
    },
    intendedHits: [1],
  },
  {
    id: 'workflow/recovery-response-returned',
    breakpoint: SEA_WORKFLOW_RECOVERY_RETURNED_BREAKPOINT,
    enclosingFunction: 'createExecutionLedgerOperatorCommands',
    total: 1,
    phase: {
      side: 'after',
      operation: 'const result = await recoverExecutionLedgerRun({',
      until: 'output.success(recoveryMessage(result.recovery));',
    },
    intendedHits: [1],
  },
  {
    id: 'workflow/reconciliation-response-returned',
    breakpoint: SEA_WORKFLOW_RECONCILIATION_RETURNED_BREAKPOINT,
    enclosingFunction: 'createExecutionLedgerOperatorCommands',
    total: 1,
    phase: {
      side: 'after',
      operation: 'const result = await reconcileExecutionLedgerRun({',
      until: 'output.success(reconciliationMessage(result.reconciliation));',
    },
    intendedHits: [1],
  },
]);

/** @type {Readonly<HarnessBreakpointRecord[]>} */
export const HARNESS_BREAKPOINT_INVENTORY = Object.freeze([
  {
    // Update writes one to five, then the failed target restores through nine.
    id: 'systemd/activation-write-committed',
    harness: 'scripts/verify-systemd-user-service-linux.js',
    breakpoint: {
      sourceSuffix: 'src/core/lib/db/tables/local-application-activation.js',
      anchor: 'return { applied: true, activation: toSnapshot(record) };',
      occurrence: 1,
    },
    enclosingFunction: 'createLocalApplicationActivation > write',
    total: 1,
    phase: { side: 'after', operation: 'await db.transactionWrite({' },
    intendedHits: [1, 2, 3, 4, 5, 6, 7, 8, 9],
  },
  {
    id: 'systemd/failing-resident-injection',
    harness: 'scripts/verify-systemd-user-service-linux.js',
    breakpoint: {
      sourceSuffix: 'src/core/runtime/services/ledger-service-command.js',
      anchor:
        "if (process.env.WHARFIE_RUNTIME_COMMAND === 'ledger-service') process.exit(0);",
      occurrence: 1,
    },
    total: 0,
    injected: true,
    intendedHits: [1],
  },
  {
    id: 'systemd/retained-adopted-before-destination-advance',
    harness: 'scripts/verify-systemd-user-service-linux.js',
    breakpoint: {
      sourceSuffix: 'src/core/runtime/application-state-readiness.js',
      anchor:
        'const destinationAuthority = await table.adoptCoordinatorAuthority(',
      occurrence: 1,
    },
    enclosingFunction: 'prepareApplicationStateReadiness',
    total: 1,
    phase: {
      side: 'before',
      operation: 'return await readiness.advanceAdopted({',
      from: 'storeId: destination.configuration.storeId,',
    },
    intendedHits: [1],
  },
  {
    id: 'systemd/destination-advanced-before-adopted-control-cas',
    harness: 'scripts/verify-systemd-user-service-linux.js',
    breakpoint: {
      sourceSuffix: 'src/core/runtime/application-state-readiness.js',
      anchor: 'return await readiness.advanceAdopted({',
      occurrence: 1,
    },
    enclosingFunction: 'prepareApplicationStateReadiness',
    total: 1,
    phase: {
      side: 'after',
      operation:
        'const destinationAuthority = await table.adoptCoordinatorAuthority(',
      until: 'const preparation = await readiness.prepare({ destination });',
    },
    intendedHits: [1],
  },
  {
    // Resolved against a real bundle; this test never pauses a process.
    id: 'sea-build-test/developer-cli-dispatch',
    harness: 'test/runtime/resources/sea-build.test.js',
    breakpoint: SEA_APP_CLI_DISPATCH_BREAKPOINT,
    enclosingFunction: 'runPackagedApp',
    total: 1,
    phase: {
      side: 'before',
      operation: 'cliExportName: options.cliExportName,',
      from: '? await options.loadDeveloperCliModule()',
    },
    intendedHits: [0],
  },
]);
