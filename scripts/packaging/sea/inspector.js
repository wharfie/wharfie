import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  attachSeaInspector,
  spawnInspectorPausedProcess,
} from '../../sea-inspector.js';
import {
  SEA_ACTIVITY_DISPATCH_BREAKPOINT,
  SEA_APP_CLI_DISPATCH_BREAKPOINT,
  SEA_CRASH_ADAPTER_BREAKPOINT,
  SEA_CRASH_DESTINATION_WRITE_BREAKPOINT,
  SEA_WORKFLOW_DISPATCH_BREAKPOINT,
} from './breakpoints.js';
import {
  CRASH_RECOVERY_TIMEOUT_MS,
  CRASH_RECOVERY_POLL_INTERVAL_MS,
  delay,
  residentServiceError,
  waitWithTimeout,
  stopResidentServiceForCleanup,
} from './children.js';

/** @typedef {import('./children.js').ResidentServiceExit} ResidentServiceExit */

/**
 * Check actual postconditions in order, not just the imported case inventory.
 * @param {Readonly<Array<{label:string}>>} cases - Reviewed matrix.
 * @param {string[]} completed - Cases through recovery and cleanup.
 */
export function assertCompletedCases(cases, completed) {
  assert.deepEqual(
    completed,
    cases.map(({ label }) => label),
  );
}

/**
 * A failed read or assertion can precede the intended kill. Reap the paused
 * process before detaching so cleanup cannot let it advance the workflow.
 * @param {{service: Parameters<typeof stopResidentServiceForCleanup>[0], inspector: Record<string, any>} | undefined} paused - Current boundary.
 */
export async function cleanupWorkflowPause(paused) {
  if (!paused) return;
  await stopResidentServiceForCleanup(paused.service);
  paused.inspector.close();
}

/**
 * Bind a breakpoint to the exact installed source bytes packaged into the SEA.
 * @param {string} installedPackageRoot - Installed tarball root.
 * @param {Record<string, any>} target - Original-source anchor.
 * @returns {Record<string, any>} - Anchor with exact expected sourcesContent.
 */
export function bindInstalledBreakpointSource(installedPackageRoot, target) {
  return {
    ...target,
    expectedSourceContent: readFileSync(
      path.join(installedPackageRoot, target.sourceSuffix),
      'utf8',
    ),
  };
}

/**
 * Require one pause to name only the expected source breakpoint.
 * @param {Record<string, any>} pause - Debugger.paused params.
 * @param {{breakpointId: string, breakpointIds?: string[], name: string}} breakpoint - Expected stop.
 * @param {string} label - Crash phase label.
 * @returns {void}
 */
function assertExactInspectorPause(pause, breakpoint, label) {
  const expectedIds = new Set(
    breakpoint.breakpointIds || [breakpoint.breakpointId],
  );
  /** @type {string[]} */
  const hitBreakpoints = pause.hitBreakpoints || [];
  assert.ok(
    hitBreakpoints.length > 0 &&
      hitBreakpoints.every((breakpointId) => expectedIds.has(breakpointId)),
    `${label} paused outside breakpoint ${breakpoint.name}: ${JSON.stringify(hitBreakpoints)}`,
  );
}

/**
 * Resume an inspected crash run through the adapter guard to its exact target.
 * The user-continuation case has no target breakpoint; its fsynced authored
 * marker is the boundary.
 * @param {Record<string, any>} inspector - Attached inspector.
 * @param {{getExit: () => ResidentServiceExit | null, getOutput: () => {stdout: string, stderr: string}}} service - Inspected moved SEA.
 * @param {Record<string, any>} scenario - Crash case.
 * @param {{breakpointId: string, breakpointIds?: string[], name: string}} adapterBreakpoint - Physical adapter-entry guard.
 * @param {{breakpointId: string, breakpointIds?: string[], name: string} | null} targetBreakpoint - Exact crash target.
 * @param {string} markerPath - Authored continuation marker.
 * @param {{breakpointId: string, breakpointIds?: string[], name: string}[]} [forbiddenBreakpoints] - Physical writes that must never be entered.
 * @returns {Promise<{adapterEntries: number, marker: Record<string, any> | null}>} - Boundary evidence.
 */
export async function resumeToSeaCrashBoundary(
  inspector,
  service,
  scenario,
  adapterBreakpoint,
  targetBreakpoint,
  markerPath,
  forbiddenBreakpoints = [],
) {
  let adapterEntries = 0;
  await inspector.resume();
  if (targetBreakpoint) {
    for (;;) {
      let pause;
      try {
        pause = await inspector.waitForPause();
      } catch (error) {
        throw residentServiceError(
          service,
          `${scenario.label} did not reach ${JSON.stringify(targetBreakpoint)}; continuation marker present=${existsSync(markerPath)}; inspector error=${error instanceof Error ? error.message : String(error)}.`,
        );
      }
      /** @type {string[]} */
      const hits = pause.hitBreakpoints || [];
      const forbidden = forbiddenBreakpoints.find((breakpoint) => {
        const ids = new Set(
          breakpoint.breakpointIds || [breakpoint.breakpointId],
        );
        return hits.some((breakpointId) => ids.has(breakpointId));
      });
      if (forbidden) {
        assertExactInspectorPause(pause, forbidden, scenario.label);
        throw residentServiceError(
          service,
          `${scenario.label} entered forbidden physical destination write ${forbidden.name}.`,
        );
      }
      const adapterIds = new Set(
        adapterBreakpoint.breakpointIds || [adapterBreakpoint.breakpointId],
      );
      if (hits.some((breakpointId) => adapterIds.has(breakpointId))) {
        assertExactInspectorPause(pause, adapterBreakpoint, scenario.label);
        adapterEntries += 1;
        assert.ok(
          adapterEntries <= scenario.adapterEntries,
          `${scenario.label} entered the destination adapter too often`,
        );
        await inspector.resume();
        continue;
      }
      assertExactInspectorPause(pause, targetBreakpoint, scenario.label);
      break;
    }
  } else {
    while (adapterEntries < scenario.adapterEntries) {
      const pause = await inspector.waitForPause();
      assertExactInspectorPause(pause, adapterBreakpoint, scenario.label);
      adapterEntries += 1;
      await inspector.resume();
    }
  }
  assert.equal(
    adapterEntries,
    scenario.adapterEntries,
    `${scenario.label} reached the wrong number of destination adapter entries`,
  );
  assert.equal(
    service.getExit(),
    null,
    `${scenario.label} moved SEA exited at its crash boundary`,
  );

  if (targetBreakpoint) return { adapterEntries, marker: null };
  const deadline = Date.now() + CRASH_RECOVERY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (service.getExit()) {
      throw residentServiceError(
        service,
        `${scenario.label} exited before its continuation marker was durable.`,
      );
    }
    // Readable bytes alone do not establish that both fsyncs returned.
    if (existsSync(`${markerPath}.synced`)) {
      return {
        adapterEntries,
        marker: JSON.parse(readFileSync(markerPath, 'utf8')),
      };
    }
    await delay(CRASH_RECOVERY_POLL_INTERVAL_MS);
  }
  throw residentServiceError(
    service,
    `${scenario.label} did not publish its durable continuation marker.`,
  );
}

/**
 * Resume one inspected successor retry to its exact crash target while
 * counting both the framework adapter entry and the physical destination
 * transaction entry. Existing managed-effect matrices intentionally use a
 * simpler adapter-only helper; successor parity needs both boundaries exact.
 * @param {Record<string, any>} inspector - Attached inspector.
 * @param {{getExit: () => ResidentServiceExit | null, getOutput: () => {stdout: string, stderr: string}}} service - Inspected moved SEA.
 * @param {{label: string, adapterEntries: number, applicationStateWrites: number}} scenario - Exact expected execution counts.
 * @param {{breakpointId: string, breakpointIds?: string[], name: string}} adapterBreakpoint - Managed adapter entry.
 * @param {{breakpointId: string, breakpointIds?: string[], name: string}} writeBreakpoint - Application-state transaction entry.
 * @param {{breakpointId: string, breakpointIds?: string[], name: string}} targetBreakpoint - Exact crash target.
 * @param {{breakpointId: string, breakpointIds?: string[], name: string}[]} forbiddenBreakpoints - Authored execution surfaces.
 * @returns {Promise<{adapterEntries: number, applicationStateWrites: number}>} - Exact physical execution evidence.
 */
export async function resumeToSeaSuccessorCrashBoundary(
  inspector,
  service,
  scenario,
  adapterBreakpoint,
  writeBreakpoint,
  targetBreakpoint,
  forbiddenBreakpoints,
) {
  let adapterEntries = 0;
  let applicationStateWrites = 0;
  await inspector.resume();
  for (;;) {
    let pause;
    try {
      pause = await inspector.waitForPause();
    } catch (error) {
      throw residentServiceError(
        service,
        `${scenario.label} did not reach ${targetBreakpoint.name}; inspector error=${error instanceof Error ? error.message : String(error)}.`,
      );
    }
    /** @type {string[]} */
    const hits = pause.hitBreakpoints || [];
    const findHit = (
      /** @type {{breakpointId: string, breakpointIds?: string[], name: string}[]} */ breakpoints,
    ) =>
      breakpoints.find((breakpoint) => {
        const ids = new Set(
          breakpoint.breakpointIds || [breakpoint.breakpointId],
        );
        return hits.some((breakpointId) => ids.has(breakpointId));
      });
    const forbidden = findHit(forbiddenBreakpoints);
    if (forbidden) {
      assertExactInspectorPause(pause, forbidden, scenario.label);
      throw residentServiceError(
        service,
        `${scenario.label} entered forbidden execution path ${forbidden.name}.`,
      );
    }
    if (findHit([adapterBreakpoint])) {
      assertExactInspectorPause(pause, adapterBreakpoint, scenario.label);
      adapterEntries += 1;
      assert.ok(
        adapterEntries <= scenario.adapterEntries,
        `${scenario.label} entered the successor adapter too often`,
      );
      await inspector.resume();
      continue;
    }
    if (findHit([writeBreakpoint])) {
      assertExactInspectorPause(pause, writeBreakpoint, scenario.label);
      applicationStateWrites += 1;
      assert.ok(
        applicationStateWrites <= scenario.applicationStateWrites,
        `${scenario.label} entered application-state too often`,
      );
      await inspector.resume();
      continue;
    }
    assertExactInspectorPause(pause, targetBreakpoint, scenario.label);
    break;
  }
  assert.equal(adapterEntries, scenario.adapterEntries);
  assert.equal(applicationStateWrites, scenario.applicationStateWrites);
  assert.equal(
    service.getExit(),
    null,
    `${scenario.label} moved SEA exited before its crash boundary`,
  );
  return { adapterEntries, applicationStateWrites };
}

/**
 * Spawn one relocated SEA command and leave it paused at an exact workflow or
 * operator response boundary. The workflow host handoff is counted separately
 * from the target so claim/recovery cases can prove that authored code never
 * became reachable.
 * @param {string} artifactPath - Relocated standalone SEA.
 * @param {string[]} args - Packaged command arguments.
 * @param {{cwd: string, env: Record<string, string>, installedPackageRoot: string, label: string, target: Record<string, any>, expectedWorkflowDispatches: number}} options - Exact boundary request.
 * @returns {Promise<{service: ReturnType<typeof spawnInspectorPausedProcess>, inspector: Record<string, any>, workflowDispatchObserved: boolean}>} - Paused process and dispatch evidence.
 */
export async function pauseRelocatedSeaAtWorkflowBoundary(
  artifactPath,
  args,
  options,
) {
  assert.ok(
    options.expectedWorkflowDispatches === 0 ||
      options.expectedWorkflowDispatches === 1,
    `${options.label} requires a boolean workflow-dispatch expectation.`,
  );
  const service = spawnInspectorPausedProcess(artifactPath, args, {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: CRASH_RECOVERY_TIMEOUT_MS,
  });
  /** @type {Record<string, any> | undefined} */
  let inspector;
  try {
    inspector = await attachSeaInspector(service, {
      timeoutMs: CRASH_RECOVERY_TIMEOUT_MS,
    });
    const target = await inspector.setSourceBreakpoint(
      options.label,
      bindInstalledBreakpointSource(
        options.installedPackageRoot,
        options.target,
      ),
    );
    const targetIsDispatch =
      options.target.sourceSuffix ===
        SEA_WORKFLOW_DISPATCH_BREAKPOINT.sourceSuffix &&
      options.target.anchor === SEA_WORKFLOW_DISPATCH_BREAKPOINT.anchor &&
      (options.target.occurrence || 1) === 1;
    const workflowDispatch = targetIsDispatch
      ? target
      : await inspector.setSourceBreakpoint(
          'workflow-activity-dispatch',
          bindInstalledBreakpointSource(
            options.installedPackageRoot,
            SEA_WORKFLOW_DISPATCH_BREAKPOINT,
          ),
        );
    const session = inspector;
    const forbidden = await Promise.all(
      [
        {
          name: 'manual-activity-dispatch',
          target: SEA_ACTIVITY_DISPATCH_BREAKPOINT,
        },
        {
          name: 'developer-cli-dispatch',
          target: SEA_APP_CLI_DISPATCH_BREAKPOINT,
        },
        {
          name: 'managed-effect-adapter',
          target: SEA_CRASH_ADAPTER_BREAKPOINT,
        },
      ].map(
        async (item) =>
          await session.setSourceBreakpoint(
            item.name,
            bindInstalledBreakpointSource(
              options.installedPackageRoot,
              item.target,
            ),
          ),
      ),
    );
    const isHit = (
      /** @type {Record<string, any>} */ pause,
      /** @type {Record<string, any>} */ breakpoint,
    ) => {
      const ids = new Set(
        breakpoint.breakpointIds || [breakpoint.breakpointId],
      );
      return (pause.hitBreakpoints || []).some((/** @type {string} */ id) =>
        ids.has(id),
      );
    };
    let workflowDispatchObserved = false;
    await inspector.resume();
    for (;;) {
      let pause;
      try {
        pause = await inspector.waitForPause();
      } catch (error) {
        throw residentServiceError(
          service,
          `${options.label} did not reach its exact breakpoint: ${error instanceof Error ? error.message : String(error)}.`,
        );
      }
      if (isHit(pause, target)) {
        assertExactInspectorPause(pause, target, options.label);
        break;
      }
      const forbiddenHit = forbidden.find((breakpoint) =>
        isHit(pause, breakpoint),
      );
      if (forbiddenHit) {
        assertExactInspectorPause(pause, forbiddenHit, options.label);
        throw residentServiceError(
          service,
          `${options.label} entered forbidden ${forbiddenHit.name}.`,
        );
      }
      if (!targetIsDispatch && isHit(pause, workflowDispatch)) {
        assertExactInspectorPause(pause, workflowDispatch, options.label);
        assert.equal(
          options.expectedWorkflowDispatches,
          1,
          `${options.label} entered an unexpected workflow activity dispatch.`,
        );
        // One source-mapped await expression can expose multiple generated
        // breakpoint locations. Durable wx markers remain the physical
        // exactly-once oracle; this guard records only whether dispatch became
        // reachable before the requested later boundary.
        workflowDispatchObserved = true;
        await inspector.resume();
        continue;
      }
      assert.fail(
        `${options.label} paused outside its exact breakpoint set: ${JSON.stringify(pause.hitBreakpoints || [])}`,
      );
    }
    assert.equal(
      Number(workflowDispatchObserved),
      options.expectedWorkflowDispatches,
      `${options.label} reached the wrong workflow dispatch surface.`,
    );
    assert.equal(service.getExit(), null);
    return { service, inspector, workflowDispatchObserved };
  } catch (error) {
    inspector?.close();
    await stopResidentServiceForCleanup(service);
    throw error;
  }
}

/**
 * Run a normally terminating moved-SEA JSON command while source-mapped
 * breakpoints prove its exact destination adapter/write count and forbid every
 * unrelated dispatch surface.
 * @param {string} artifactPath - Relocated standalone SEA.
 * @param {string[]} args - Packaged command arguments.
 * @param {{cwd: string, env: Record<string, string>, installedPackageRoot: string, label: string, forbiddenTargets?: Array<{name: string, target: Record<string, any>}>, allowedAdapterEntries?: number, allowedApplicationStateWrites?: number, expectedExitCode?: number, writeBreakpointTarget?: Record<string, any>}} options - Guard inputs.
 * @returns {Promise<{serialized: string, value: Record<string, any>, adapterEntries: number, applicationStateWrites: number, stderr: string}>} - Exact command response and dispatch evidence.
 */
export async function runInspectorGuardedSeaJson(artifactPath, args, options) {
  const allowedAdapterEntries = options.allowedAdapterEntries || 0;
  const allowedApplicationStateWrites =
    options.allowedApplicationStateWrites || 0;
  const expectedExitCode = options.expectedExitCode || 0;
  assert.ok(
    Number.isInteger(allowedAdapterEntries) && allowedAdapterEntries >= 0,
  );
  assert.ok(
    Number.isInteger(allowedApplicationStateWrites) &&
      allowedApplicationStateWrites >= 0,
  );
  assert.ok(Number.isInteger(expectedExitCode) && expectedExitCode >= 0);
  const service = spawnInspectorPausedProcess(artifactPath, args, {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: CRASH_RECOVERY_TIMEOUT_MS,
  });
  /** @type {Record<string, any> | undefined} */
  let inspector;
  try {
    inspector = await attachSeaInspector(service, {
      timeoutMs: CRASH_RECOVERY_TIMEOUT_MS,
    });
    const adapterBreakpoint = await inspector.setSourceBreakpoint(
      'destination-adapter-entry',
      bindInstalledBreakpointSource(
        options.installedPackageRoot,
        SEA_CRASH_ADAPTER_BREAKPOINT,
      ),
    );
    const writeBreakpoint = await inspector.setSourceBreakpoint(
      'application-state-write-entry',
      bindInstalledBreakpointSource(
        options.installedPackageRoot,
        options.writeBreakpointTarget || SEA_CRASH_DESTINATION_WRITE_BREAKPOINT,
      ),
    );
    const session = inspector;
    const additionalForbiddenBreakpoints = await Promise.all(
      (options.forbiddenTargets || []).map(
        async ({ name, target }) =>
          await session.setSourceBreakpoint(
            name,
            bindInstalledBreakpointSource(options.installedPackageRoot, target),
          ),
      ),
    );
    let adapterEntries = 0;
    let applicationStateWrites = 0;
    const waitForPause = () =>
      session.waitForPause().then(
        (/** @type {Record<string, any>} */ value) => ({
          kind: 'pause',
          value,
        }),
        (/** @type {unknown} */ error) => ({ kind: 'inspector-error', error }),
      );
    let pause = waitForPause();
    await inspector.resume();
    const deadline = Date.now() + CRASH_RECOVERY_TIMEOUT_MS;
    /** @type {Record<string, any> | undefined} */
    let value;
    /** @type {string | undefined} */
    let serialized;
    while (Date.now() < deadline) {
      const next = await Promise.race([
        pause,
        delay(CRASH_RECOVERY_POLL_INTERVAL_MS).then(() => ({
          kind: 'poll',
        })),
      ]);
      if (next.kind === 'pause') {
        /** @type {string[]} */
        const hits = next.value.hitBreakpoints || [];
        const forbidden = additionalForbiddenBreakpoints.find((breakpoint) => {
          const ids = new Set(
            breakpoint.breakpointIds || [breakpoint.breakpointId],
          );
          return hits.some((breakpointId) => ids.has(breakpointId));
        });
        if (forbidden) {
          assertExactInspectorPause(next.value, forbidden, options.label);
          throw residentServiceError(
            service,
            `${options.label} entered forbidden execution path ${forbidden.name}.`,
          );
        }
        const adapterIds = new Set(
          adapterBreakpoint.breakpointIds || [adapterBreakpoint.breakpointId],
        );
        if (hits.some((breakpointId) => adapterIds.has(breakpointId))) {
          assertExactInspectorPause(
            next.value,
            adapterBreakpoint,
            options.label,
          );
          adapterEntries += 1;
          assert.ok(
            adapterEntries <= allowedAdapterEntries,
            `${options.label} entered the destination adapter too often`,
          );
          pause = waitForPause();
          await inspector.resume();
          continue;
        }
        const writeIds = new Set(
          writeBreakpoint.breakpointIds || [writeBreakpoint.breakpointId],
        );
        if (hits.some((breakpointId) => writeIds.has(breakpointId))) {
          assertExactInspectorPause(next.value, writeBreakpoint, options.label);
          applicationStateWrites += 1;
          assert.ok(
            applicationStateWrites <= allowedApplicationStateWrites,
            `${options.label} entered the application-state write too often`,
          );
          pause = waitForPause();
          await inspector.resume();
          continue;
        }
        assert.fail(
          `${options.label} paused outside its execution guards: ${JSON.stringify(hits)}`,
        );
      }
      if (next.kind === 'inspector-error' && !service.getExit()) {
        throw residentServiceError(
          service,
          `${options.label} inspector failed: ${next.error instanceof Error ? next.error.message : String(next.error)}`,
        );
      }
      const output = service.getOutput();
      const candidate = output.stdout.trim();
      if (candidate) {
        try {
          value = JSON.parse(candidate);
          serialized = candidate;
          break;
        } catch {
          // The complete one-line JSON response has not drained yet.
        }
      }
      if (service.getExit()) {
        await service.exited;
        throw residentServiceError(
          service,
          `${options.label} exited before returning valid JSON.`,
        );
      }
    }
    if (!value || serialized === undefined) {
      throw residentServiceError(
        service,
        `${options.label} returned no JSON within ${CRASH_RECOVERY_TIMEOUT_MS}ms.`,
      );
    }
    inspector.close();
    inspector = undefined;
    const exited = await waitWithTimeout(
      service.exited,
      CRASH_RECOVERY_TIMEOUT_MS,
      `${options.label} inspector-detached exit`,
    );
    assert.deepEqual(
      exited,
      { code: expectedExitCode, signal: null },
      residentServiceError(service, `${options.label} exited unsuccessfully.`),
    );
    assert.equal(
      adapterEntries,
      allowedAdapterEntries,
      `${options.label} entered the destination adapter the wrong number of times`,
    );
    assert.equal(
      applicationStateWrites,
      allowedApplicationStateWrites,
      `${options.label} entered the application-state write the wrong number of times`,
    );
    return {
      serialized,
      value,
      adapterEntries,
      applicationStateWrites,
      stderr: service.getOutput().stderr,
    };
  } finally {
    inspector?.close();
    await stopResidentServiceForCleanup(service);
  }
}
