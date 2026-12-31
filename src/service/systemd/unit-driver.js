import path from 'node:path';

import {
  createSystemdUserServiceInstallation,
  createSystemdUserServiceUnit,
  isStoppedRollbackSource,
  validateSystemdUserServiceRelease,
} from './systemd-user-service.js';
import {
  hasCode,
  assertRealPath,
  readManagedTextFile,
  ensureManagedDirectory,
  ensureSharedDirectory,
  ensureManagedServiceRoot,
  hasManagedServiceRoot,
  writeFileAtomic,
  selectRelease,
  hasSameArtifactBytes,
  hasSameReleaseReference,
  readSelectedRelease,
  rollbackPublication,
} from './release-files.js';

/**
 * Establish the fixed user-unit directory component by component.
 * @param {typeof import('node:fs').promises} fsOps - Filesystem implementation.
 * @param {Readonly<Record<string, string>>} layout - Derived layout.
 * @param {number} uid - Required filesystem owner.
 * @returns {Promise<void>} - Resolves after the unit parent is safe.
 */
export async function ensureManagedUnitDirectory(fsOps, layout, uid) {
  await ensureSharedDirectory(
    fsOps,
    layout.configRoot,
    'Wharfie config root',
    uid,
  );
  const systemdRoot = path.join(layout.configRoot, 'systemd');
  await ensureSharedDirectory(
    fsOps,
    systemdRoot,
    'Systemd user config root',
    uid,
  );
  await ensureSharedDirectory(
    fsOps,
    path.dirname(layout.unitPath),
    'Systemd user unit directory',
    uid,
  );
}

/**
 * Validate the existing fixed user-unit directory component by component.
 * @param {typeof import('node:fs').promises} fsOps - Filesystem implementation.
 * @param {Readonly<Record<string, string>>} layout - Derived layout.
 * @param {number} uid - Required filesystem owner.
 * @returns {Promise<void>} - Resolves after the unit parent is safe.
 */
async function assertManagedUnitDirectory(fsOps, layout, uid) {
  const directories = [
    [layout.configRoot, 'Wharfie config root'],
    [path.join(layout.configRoot, 'systemd'), 'Systemd user config root'],
    [path.dirname(layout.unitPath), 'Systemd user unit directory'],
  ];
  for (const [directory, label] of directories) {
    await assertRealPath(fsOps, directory, 'directory', label, uid);
  }
}

/**
 * Classify the fixed local unit without exposing its bytes in status output.
 * @param {{fsOps: typeof import('node:fs').promises, layout: Readonly<Record<string, string>>, uid: number}} options - Fixed unit boundary.
 * @returns {Promise<Readonly<{state: 'absent'|'managed'|'conflicting', error?: unknown}>>} - Local unit state.
 */
export async function inspectFixedUnitFile(options) {
  try {
    await assertManagedUnitDirectory(
      options.fsOps,
      options.layout,
      options.uid,
    );
    const contents = await readManagedTextFile({
      fsOps: options.fsOps,
      filePath: options.layout.unitPath,
      label: 'Systemd user unit',
      uid: options.uid,
    });
    return Object.freeze({
      state:
        contents === createSystemdUserServiceUnit({ layout: options.layout })
          ? 'managed'
          : 'conflicting',
    });
  } catch (error) {
    if (hasCode(error, 'ENOENT')) {
      return Object.freeze({ state: 'absent' });
    }
    return Object.freeze({ state: 'conflicting', error });
  }
}

/**
 * Verify that the installed selector still names the exact immutable regular
 * file and receipt recorded by the installation. This is intentionally done
 * before start/restart and for each explicit status observation.
 * @param {{fsOps: typeof import('node:fs').promises, installation: Readonly<Record<string, any>>, inspectBytes: typeof import('../../host/packaged-artifact.js').inspectArtifactBytes, uid: number}} options - Installed selection.
 * @returns {Promise<Readonly<Record<string, any>>>} - Verified integrity view.
 */
export async function verifyInstalledSelection(options) {
  const { installation } = options;
  const layout = installation.layout;
  if (!(await hasManagedServiceRoot(options.fsOps, layout, options.uid))) {
    throw new Error('Installed systemd user-service root is missing.');
  }
  for (const [directory, label] of [
    [layout.stateRoot, 'Installed systemd user-service state root'],
    [layout.controlPath, 'Installed systemd user-service control root'],
    [
      layout.applicationStatePath,
      'Installed systemd user-service application-state root',
    ],
  ]) {
    await assertRealPath(
      options.fsOps,
      directory,
      'directory',
      label,
      options.uid,
    );
  }
  await assertManagedUnitDirectory(options.fsOps, layout, options.uid);
  const unit = await readManagedTextFile({
    fsOps: options.fsOps,
    filePath: layout.unitPath,
    label: 'Installed systemd user unit',
    uid: options.uid,
  });
  if (unit !== createSystemdUserServiceUnit({ layout })) {
    throw new Error('Installed systemd user unit was changed.');
  }
  const expectedLink = path.join('releases', installation.current.artifactId);
  const linkStats = await options.fsOps.lstat(layout.currentLink);
  if (!linkStats.isSymbolicLink()) {
    throw new Error(
      'Installed systemd user-service current selection must be a symbolic link.',
    );
  }
  const selected = await options.fsOps.readlink(layout.currentLink);
  if (selected !== expectedLink) {
    throw new Error(
      'Installed systemd user-service current selection was changed.',
    );
  }

  const releaseDirectory = path.join(
    layout.releasesRoot,
    installation.current.artifactId,
  );
  const releasePath = path.join(releaseDirectory, 'release.json');
  await assertRealPath(
    options.fsOps,
    layout.releasesRoot,
    'directory',
    'Installed systemd user-service releases root',
    options.uid,
  );
  await assertRealPath(
    options.fsOps,
    releaseDirectory,
    'directory',
    'Installed systemd user-service release directory',
    options.uid,
  );
  await assertRealPath(
    options.fsOps,
    releasePath,
    'file',
    'Installed systemd user-service release receipt',
    options.uid,
  );
  await assertRealPath(
    options.fsOps,
    installation.current.artifactPath,
    'file',
    'Installed systemd user-service artifact',
    options.uid,
  );
  const release = validateSystemdUserServiceRelease(
    JSON.parse(
      await readManagedTextFile({
        fsOps: options.fsOps,
        filePath: releasePath,
        label: 'Installed systemd user-service release receipt',
        uid: options.uid,
      }),
    ),
  );
  if (JSON.stringify(release) !== JSON.stringify(installation.current)) {
    throw new Error(
      'Installed systemd user-service release receipt was changed.',
    );
  }
  const observed = await options.inspectBytes(
    installation.current.artifactPath,
  );
  if (!hasSameArtifactBytes(observed, installation.current)) {
    throw new Error(
      'Installed systemd user-service artifact bytes were changed.',
    );
  }
  return Object.freeze({
    status: 'verified',
    artifactId: installation.current.artifactId,
    revisionId: installation.current.revisionId,
  });
}

/**
 * Require systemd to resolve the unit name from Wharfie's fixed fragment
 * without administrator or generator drop-ins. Cache freshness is checked
 * separately so missing local bytes can be restored before daemon-reload.
 * @param {Readonly<Record<string, any>>} systemd - Parsed manager state.
 * @param {Readonly<Record<string, string>>} layout - Expected unit layout.
 * @returns {boolean} - Whether the loaded source identity is exact.
 */
export function hasExpectedUnitSource(systemd, layout) {
  return (
    systemd.loadState === 'loaded' &&
    systemd.fragmentPath === layout.unitPath &&
    systemd.dropInPaths === ''
  );
}

/**
 * @param {Readonly<Record<string, any>>} systemd - Parsed manager state.
 * @param {Readonly<Record<string, string>>} layout - Expected unit layout.
 * @returns {boolean} - Whether exact effective wiring is also fresh.
 */
export function hasExpectedEffectiveUnit(systemd, layout) {
  return (
    hasExpectedUnitSource(systemd, layout) && systemd.needDaemonReload === false
  );
}

/**
 * Refuse a unit name already resolved from another fragment or modified by
 * drop-ins before Wharfie publishes release or durable state.
 * @param {Readonly<Record<string, any>>} systemd - Parsed manager state.
 * @param {Readonly<Record<string, string>>} layout - Candidate unit layout.
 * @returns {void} - Returns when the name is absent or already exact.
 */
export function assertNoForeignEffectiveUnit(systemd, layout) {
  if (systemd.loadState === 'not-found') return;
  if (!hasExpectedEffectiveUnit(systemd, layout)) {
    throw new Error(
      'Systemd user-service unit name is already claimed by another or stale effective configuration.',
    );
  }
}

/** @typedef {Readonly<Record<string, string>>} Layout */
/** @typedef {Readonly<Record<string, any>>} ServiceRecord */
/** @typedef {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number, filesystemUid: number}} ServiceContext */

/**
 * Verify and converge the physical projection under the caller’s service lock.
 * @param {{
 *   fsOps: typeof import('node:fs').promises,
 *   readManagerUnitPaths: (timeoutMs?: number) => Promise<string[]>,
 *   systemctl: (args: string[], timeoutMs?: number) => Promise<{stdout: string, stderr: string}>,
 *   readSystemd: (layout: Layout, timeoutMs?: number) => Promise<ServiceRecord>,
 *   readProjectionReleases: (context: ServiceContext, projection: ServiceRecord) => Promise<{current: ServiceRecord, previous: ServiceRecord | null}>,
 *   readInstallation: (layout: Layout, uid: number, filesystemUid: number, target: unknown, readOptions?: {allowUninstalledTargetMismatch?: boolean}) => Promise<ServiceRecord | null>,
 *   inspectBytes: typeof import('../../host/packaged-artifact.js').inspectArtifactBytes,
 *   readLinger: (uid: number, timeoutMs?: number) => Promise<boolean>,
 *   assertLinger: (uid: number) => Promise<void>,
 *   observeRuntime: (layout: Layout, checks: {checkResidentOwner?: boolean, checkManualOwner?: boolean, rollbackBoundary?: boolean}) => Promise<ServiceRecord | null>,
 *   readUninstallMarker: (context: ServiceContext, installation: ServiceRecord | null) => Promise<ServiceRecord | null>,
 *   createToken: () => string,
 *   now: () => number,
 * }} ports - Manager capabilities.
 * @returns {{
 *   assertNoOtherUnitClaims: (layout: Layout, unitPaths: string[]) => Promise<void>,
 *   prepareManagerUnitDirectory: (layout: Layout, uid: number) => Promise<string[]>,
 *   assertUnitEnabled: (installation: ServiceRecord) => Promise<void>,
 *   assertExpectedEffectiveUnit: (installation: ServiceRecord) => Promise<ServiceRecord>,
 *   verifyPhysicalSelection: (context: ServiceContext, projection: ServiceRecord) => Promise<{installation: ServiceRecord, integrity: ServiceRecord, systemd: ServiceRecord}>,
 *   requireStoppedRollbackSource: (context: {layout: Layout, uid: number, filesystemUid: number}, source: ServiceRecord) => Promise<void>,
 *   convergePhysicalSelection: (context: ServiceContext, activation: ReturnType<typeof import('../../ledger/local-application-activation.js').createLocalApplicationActivation>, projection: ServiceRecord, assertRollbackIdle: (source:Readonly<Record<string,any>>, target:Readonly<Record<string,any>>) => Promise<void>) => Promise<void>,
 *   verifyPhysicalAbsence: (context: ServiceContext) => Promise<void>,
 *   inspectPhysicalSelectionRepair: (context: ServiceContext, projection: ServiceRecord) => Promise<Readonly<{needsRepair: boolean}>>,
 * }} - Bound operations for this service manager.
 */
export function createUnitDriver({
  fsOps,
  readManagerUnitPaths,
  systemctl,
  readSystemd,
  readProjectionReleases,
  readInstallation,
  inspectBytes,
  readLinger,
  assertLinger,
  observeRuntime,
  readUninstallMarker,
  createToken,
  now,
}) {
  /**
   * Refuse removal when another manager search directory already contains the
   * same unit name. Removing Wharfie's higher-priority file must not reveal a
   * lower-priority foreign unit after daemon-reload.
   * @param {Readonly<Record<string, string>>} layout - Fixed service layout.
   * @param {string[]} unitPaths - Fresh manager search path.
   * @returns {Promise<void>} - Resolves only when no second claim exists.
   */
  async function assertNoOtherUnitClaims(layout, unitPaths) {
    for (const unitDirectory of unitPaths) {
      const candidate = path.join(unitDirectory, layout.unitName);
      if (candidate === layout.unitPath) continue;
      try {
        await fsOps.lstat(candidate);
      } catch (error) {
        if (hasCode(error, 'ENOENT')) continue;
        throw error;
      }
      throw new Error(
        'Systemd user-service unit name is also claimed in another manager search directory.',
      );
    }
  }

  /**
   * Create and validate only the stable account-home unit directory, then
   * require the live manager to include it in its actual lookup path. A fresh
   * manager may omit a directory until it exists and daemon-reload recomputes
   * UnitPath, so retry exactly once after that bounded preparation.
   * @param {Readonly<Record<string, string>>} layout - Candidate service layout.
   * @param {number} uid - Required filesystem owner.
   * @returns {Promise<string[]>} - Fresh reachable manager search path.
   */
  async function prepareManagerUnitDirectory(layout, uid) {
    const unitDirectory = path.dirname(layout.unitPath);
    let unitPaths = await readManagerUnitPaths();
    await ensureManagedUnitDirectory(fsOps, layout, uid);
    if (unitPaths.includes(unitDirectory)) return unitPaths;
    await systemctl(['daemon-reload']);
    unitPaths = await readManagerUnitPaths();
    if (!unitPaths.includes(unitDirectory)) {
      throw new Error(
        `Systemd user manager does not search Wharfie's fixed unit directory ${unitDirectory}; remove conflicting manager path overrides and restart the user manager before installing.`,
      );
    }
    return unitPaths;
  }

  /**
   * Refuse to start an installed service whose persistent enablement was
   * changed outside Wharfie. Re-running install is the explicit repair path.
   * @param {Readonly<Record<string, any>>} installation - Installed state.
   * @returns {Promise<void>} - Resolves while persistent enablement is intact.
   */
  async function assertUnitEnabled(installation) {
    const systemd = await assertExpectedEffectiveUnit(installation);
    if (systemd.unitFileState !== 'enabled') {
      throw new Error(
        'Installed systemd user service is no longer enabled; rerun service install to repair it.',
      );
    }
  }

  /**
   * Resolve the unit name before any lifecycle mutation and require it to be
   * Wharfie's exact fragment without drop-ins. This refuses an observed
   * higher-precedence foreign unit; concurrent mutation by another same-UID
   * process remains inside the documented trusted-user boundary.
   * @param {Readonly<Record<string, any>>} installation - Installed state.
   * @returns {Promise<Readonly<Record<string, any>>>} - Exact manager state.
   */
  async function assertExpectedEffectiveUnit(installation) {
    const systemd = await readSystemd(installation.layout);
    if (!hasExpectedEffectiveUnit(systemd, installation.layout)) {
      throw new Error(
        'Systemd loaded a different unit or additional drop-ins, or its unit cache is stale; rerun service install after removing the override.',
      );
    }
    return systemd;
  }

  /**
   * Verify the exact receipt, selector, immutable releases, fixed unit and
   * persistent manager wiring represented by one activation projection.
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number, filesystemUid: number}} context - App context.
   * @param {Readonly<Record<string, any>>} projection - Exact projection.
   * @returns {Promise<{installation: Readonly<Record<string, any>>, integrity: Readonly<Record<string, any>>, systemd: Readonly<Record<string, any>>}>} - Verified physical projection.
   */
  async function verifyPhysicalSelection(context, projection) {
    const releases = await readProjectionReleases(context, projection);
    const installation = await readInstallation(
      context.layout,
      context.uid,
      context.filesystemUid,
      context.pair.runtime.target,
    );
    if (!installation || installation.state !== 'installed') {
      throw new Error(
        'Systemd activation selection has no installed projection receipt.',
      );
    }
    if (
      !hasSameReleaseReference(installation.current, projection.current) ||
      (projection.previous
        ? !hasSameReleaseReference(installation.previous, projection.previous)
        : installation.previous !== null)
    ) {
      throw new Error(
        'Systemd activation receipt disagrees with its durable selection projection.',
      );
    }
    if (
      JSON.stringify(installation.current) !==
        JSON.stringify(releases.current) ||
      (releases.previous
        ? JSON.stringify(installation.previous) !==
          JSON.stringify(releases.previous)
        : installation.previous !== null)
    ) {
      throw new Error(
        'Systemd activation receipt does not retain the exact immutable release records.',
      );
    }
    const selected = await readSelectedRelease({
      fsOps,
      layout: context.layout,
      inspectBytes,
      uid: context.filesystemUid,
      target: context.pair.runtime.target,
    });
    if (!hasSameReleaseReference(selected, projection.current)) {
      throw new Error(
        'Systemd activation selector disagrees with its durable projection.',
      );
    }
    const integrity = await verifyInstalledSelection({
      fsOps,
      installation,
      inspectBytes,
      uid: context.filesystemUid,
    });
    const systemd = await assertExpectedEffectiveUnit(installation);
    if (systemd.unitFileState !== 'enabled') {
      throw new Error(
        'Systemd activation projection is not persistently enabled.',
      );
    }
    if (!(await readLinger(context.uid))) {
      throw new Error(
        'Systemd activation projection is not boot persistent because lingering is disabled.',
      );
    }
    return { installation, integrity, systemd };
  }

  /**
   * Never infer a dead source from a durable phase or a PID alone. Read the
   * lifecycle against the transition source even if a previous attempt has
   * already published the target symlink or receipt.
   * @param {{layout: Readonly<Record<string, string>>, uid: number, filesystemUid: number}} context - Locked service.
   * @param {Readonly<Record<string, any>>} source - Original rollback source.
   */
  async function requireStoppedRollbackSource(context, source) {
    const { layout } = context;
    const unit = await inspectFixedUnitFile({
      fsOps,
      layout,
      uid: context.filesystemUid,
    });
    await assertLinger(context.uid);
    const runtime = await observeRuntime(layout, { checkResidentOwner: true });
    const systemd = await readSystemd(layout);
    if (
      unit.state !== 'managed' ||
      !hasExpectedEffectiveUnit(systemd, layout) ||
      !isStoppedRollbackSource(systemd, runtime, source)
    )
      throw new Error(
        'Cannot prove the exact unhealthy rollback source remains stopped.',
      );
  }

  /**
   * Publish or repair a selector/receipt/unit projection only from references
   * already authorized by the durable activation transition. Either selector
   * or receipt may have reached disk first before a crash.
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number, filesystemUid: number}} context - App context.
   * @param {ReturnType<typeof import('../../ledger/local-application-activation.js').createLocalApplicationActivation>} activation - Activation store.
   * @param {Readonly<Record<string, any>>} projection - Desired projection.
   * @param {(source:Readonly<Record<string,any>>, target:Readonly<Record<string,any>>) => Promise<void>} assertRollbackIdle - Locked work, admission and authority proof.
   * @returns {Promise<void>} - Resolves after exact persistent selection.
   */
  async function convergePhysicalSelection(
    context,
    activation,
    projection,
    assertRollbackIdle,
  ) {
    const releases = await readProjectionReleases(context, projection);
    const durable = await activation.get({
      appId: context.pair.runtime.appId,
    });
    if (!durable) {
      throw new Error(
        'Systemd activation selection requires durable activation authority.',
      );
    }
    if (
      projection.transitionId !== null &&
      projection.transitionId !== undefined &&
      durable.transition?.transitionId !== projection.transitionId
    ) {
      throw new Error(
        'Systemd activation selection transition changed before publication.',
      );
    }
    const authorizedReferences = [
      durable.selected,
      durable.desired,
      durable.rollbackCandidate,
      durable.transition?.source,
      durable.transition?.target,
    ].filter(Boolean);
    /**
     * @param {Readonly<Record<string, any>> | null} release - Physical release.
     * @returns {boolean} Whether durable state authorizes it.
     */
    const isAuthorized = (release) =>
      release === null ||
      authorizedReferences.some((reference) =>
        hasSameReleaseReference(release, reference),
      );

    const unitPaths = await prepareManagerUnitDirectory(
      context.layout,
      context.filesystemUid,
    );
    await assertNoOtherUnitClaims(context.layout, unitPaths);
    await ensureManagedServiceRoot(
      fsOps,
      context.layout,
      context.filesystemUid,
    );
    for (const [directory, label] of [
      [context.layout.stateRoot, 'Systemd user-service state root'],
      [context.layout.controlPath, 'Systemd user-service control root'],
      [
        context.layout.applicationStatePath,
        'Systemd user-service application-state root',
      ],
    ]) {
      await ensureManagedDirectory(
        fsOps,
        directory,
        label,
        context.filesystemUid,
      );
    }

    const existing = await readInstallation(
      context.layout,
      context.uid,
      context.filesystemUid,
      context.pair.runtime.target,
      { allowUninstalledTargetMismatch: true },
    );
    if (
      existing?.state === 'installed' &&
      (!isAuthorized(existing.current) || !isAuthorized(existing.previous))
    ) {
      throw new Error(
        'Systemd installation receipt names a release outside durable activation authority.',
      );
    }
    if (await readUninstallMarker(context, existing)) {
      throw new Error(
        'Systemd user-service uninstall is incomplete; finish uninstall before activation.',
      );
    }
    const selected = await readSelectedRelease({
      fsOps,
      layout: context.layout,
      inspectBytes,
      uid: context.filesystemUid,
      target: context.pair.runtime.target,
    });
    if (selected && !isAuthorized(selected)) {
      throw new Error(
        'Systemd selector names a release outside durable activation authority.',
      );
    }
    const unitFile = await inspectFixedUnitFile({
      fsOps,
      layout: context.layout,
      uid: context.filesystemUid,
    });
    if (unitFile.state === 'conflicting') {
      throw new Error(
        'Systemd user unit path contains unverified or different content.',
      );
    }
    let knownUnit = await readSystemd(context.layout);
    if (knownUnit.loadState !== 'not-found') {
      if (!hasExpectedUnitSource(knownUnit, context.layout)) {
        throw new Error(
          'Systemd user-service unit name is claimed by another effective configuration.',
        );
      }
      if (unitFile.state === 'managed' && knownUnit.needDaemonReload) {
        await systemctl(['daemon-reload']);
        knownUnit = await readSystemd(context.layout);
      }
      if (
        unitFile.state === 'managed' &&
        !hasExpectedEffectiveUnit(knownUnit, context.layout)
      ) {
        throw new Error(
          'Systemd user-service manager has stale or conflicting effective wiring.',
        );
      }
    }

    if (durable.transition?.retryTarget) {
      const { source, target, transitionId } = durable.transition;
      // A crash can split the selector and receipt writes. Only the original
      // pair or that pair in the process of being reversed is admissible.
      if (
        projection.transitionId !== transitionId ||
        !hasSameReleaseReference(projection.current, target) ||
        !hasSameReleaseReference(projection.previous, source) ||
        !releases.previous ||
        !rollbackPublication(
          existing,
          selected,
          releases.previous,
          releases.current,
        )
      )
        throw new Error('The unhealthy rollback release pair has changed.');
      // The earlier stop and controller status may predate a crash or a
      // long release verification. Recheck at the actual publication point.
      const { appId } = durable;
      await assertRollbackIdle(source, target);
      await requireStoppedRollbackSource(context, source);
      await activation.assertCanSelect({ appId, transitionId });
    }
    if (!hasSameReleaseReference(selected, projection.current)) {
      await selectRelease({
        fsOps,
        layout: context.layout,
        artifactId: releases.current.artifactId,
        token: createToken(),
      });
    }
    const observedAt = now();
    const installation = createSystemdUserServiceInstallation({
      layout: context.layout,
      uid: context.uid,
      current: releases.current,
      ...(releases.previous ? { previous: releases.previous } : {}),
      state: 'installed',
      pausedRestore: projection.pausedRestore,
      installedAt: existing?.installedAt ?? releases.current.installedAt,
      updatedAt: Math.max(
        existing?.updatedAt ?? releases.current.installedAt,
        observedAt,
      ),
    });
    await writeFileAtomic({
      fsOps,
      filePath: context.layout.installationPath,
      contents: `${JSON.stringify(installation, null, 2)}\n`,
      mode: 0o600,
      token: createToken(),
      uid: context.filesystemUid,
    });

    if (unitFile.state === 'absent') {
      await writeFileAtomic({
        fsOps,
        filePath: context.layout.unitPath,
        contents: createSystemdUserServiceUnit({ layout: context.layout }),
        mode: 0o600,
        token: createToken(),
        uid: context.filesystemUid,
      });
    }
    await systemctl(['daemon-reload']);
    const loaded = await readSystemd(context.layout);
    if (!hasExpectedEffectiveUnit(loaded, context.layout)) {
      throw new Error(
        "Systemd did not load Wharfie's exact activation unit without drop-ins.",
      );
    }
    await systemctl(['enable', context.layout.unitName]);
    await verifyPhysicalSelection(context, projection);
  }

  /**
   * Prove there is no physical service projection before creating the first
   * activation record. Immutable staged releases and the fixed control/state
   * directories are deliberately not wiring.
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number, filesystemUid: number}} context - App context.
   * @returns {Promise<void>} - Resolves only for exact absence.
   */
  async function verifyPhysicalAbsence(context) {
    const installation = await readInstallation(
      context.layout,
      context.uid,
      context.filesystemUid,
      context.pair.runtime.target,
      { allowUninstalledTargetMismatch: true },
    );
    if (installation && installation.state !== 'uninstalled') {
      throw new Error(
        'Systemd activation is missing while an installation receipt exists.',
      );
    }
    if (await readUninstallMarker(context, null)) {
      throw new Error(
        'Systemd activation is missing while an uninstall marker exists.',
      );
    }
    const selected = await readSelectedRelease({
      fsOps,
      layout: context.layout,
      inspectBytes,
      uid: context.filesystemUid,
      target: context.pair.runtime.target,
    });
    if (selected) {
      throw new Error(
        'Systemd activation is missing while an executable selector exists.',
      );
    }
    let fixedUnitExists = true;
    try {
      await fsOps.lstat(context.layout.unitPath);
    } catch (error) {
      if (hasCode(error, 'ENOENT')) fixedUnitExists = false;
      else throw error;
    }
    if (fixedUnitExists) {
      throw new Error(
        'Systemd activation is missing while fixed unit wiring exists.',
      );
    }
    let systemd = await readSystemd(context.layout);
    if (systemd.loadState !== 'not-found') {
      throw new Error(
        'Systemd activation is missing while effective manager wiring exists.',
      );
    }
    if (systemd.needDaemonReload) {
      await systemctl(['daemon-reload']);
      systemd = await readSystemd(context.layout);
    }
    if (
      systemd.loadState !== 'not-found' ||
      systemd.needDaemonReload !== false
    ) {
      throw new Error(
        'Systemd activation cannot prove fresh effective-manager absence.',
      );
    }
  }

  /**
   * Prove that any existing receipt, selector, and manager wiring is either
   * absent or an authorized projection of the durable ACTIVE selection. This
   * check is deliberately read-only and must complete before reinstall stops
   * a running service.
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number, filesystemUid: number}} context - App context.
   * @param {Readonly<Record<string, any>>} projection - Exact durable projection.
   * @returns {Promise<Readonly<{needsRepair: boolean}>>} Repair classification after authority proof.
   */
  async function inspectPhysicalSelectionRepair(context, projection) {
    const releases = await readProjectionReleases(context, projection);
    const installation = await readInstallation(
      context.layout,
      context.uid,
      context.filesystemUid,
      context.pair.runtime.target,
    );
    if (
      installation &&
      (!hasSameReleaseReference(installation.current, projection.current) ||
        !hasSameReleaseReference(installation.previous, projection.previous) ||
        JSON.stringify(installation.current) !==
          JSON.stringify(releases.current) ||
        (releases.previous
          ? JSON.stringify(installation.previous) !==
            JSON.stringify(releases.previous)
          : installation.previous !== null))
    ) {
      throw new Error(
        'Systemd installation receipt is outside durable activation repair authority.',
      );
    }
    if (await readUninstallMarker(context, installation)) {
      throw new Error(
        'Systemd user-service uninstall is incomplete; finish uninstall before reinstalling.',
      );
    }
    const selected = await readSelectedRelease({
      fsOps,
      layout: context.layout,
      inspectBytes,
      uid: context.filesystemUid,
      target: context.pair.runtime.target,
    });
    if (selected && !hasSameReleaseReference(selected, projection.current)) {
      throw new Error(
        'Systemd selector is outside durable activation repair authority.',
      );
    }
    const unitFile = await inspectFixedUnitFile({
      fsOps,
      layout: context.layout,
      uid: context.filesystemUid,
    });
    if (unitFile.state === 'conflicting') {
      throw new Error(
        'Systemd user unit path contains unverified or different content.',
      );
    }
    const unitPaths = await readManagerUnitPaths();
    if (!unitPaths.includes(path.dirname(context.layout.unitPath))) {
      throw new Error(
        "Systemd user manager no longer searches Wharfie's fixed unit directory.",
      );
    }
    await assertNoOtherUnitClaims(context.layout, unitPaths);
    const systemd = await readSystemd(context.layout);
    if (
      systemd.loadState !== 'not-found' &&
      !hasExpectedUnitSource(systemd, context.layout)
    ) {
      throw new Error(
        'Systemd user-service unit name is claimed by different effective wiring.',
      );
    }
    return Object.freeze({
      needsRepair:
        installation?.state !== 'installed' ||
        selected === null ||
        unitFile.state !== 'managed' ||
        !hasExpectedEffectiveUnit(systemd, context.layout) ||
        systemd.unitFileState !== 'enabled',
    });
  }

  return {
    assertNoOtherUnitClaims,
    prepareManagerUnitDirectory,
    assertUnitEnabled,
    assertExpectedEffectiveUnit,
    verifyPhysicalSelection,
    requireStoppedRollbackSource,
    convergePhysicalSelection,
    verifyPhysicalAbsence,
    inspectPhysicalSelectionRepair,
  };
}
