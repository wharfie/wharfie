import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

import { confirmGroupExit } from '../../lib/code-execution/activity-helper.js';
import { getLocalAppStorageLayout } from '../../lib/config/local-app-storage-context.js';
import { readLmdbHolderLockIdentity } from '../../lib/db/lmdb-holder-lock.js';
import {
  applicationStateReadinessAuthority,
  createApplicationStateReadinessStore,
} from '../../lib/db/tables/application-state-readiness.js';
import { createCoordinatorAuthority } from '../../lib/db/tables/coordinator-authority.js';
import {
  createLedgerServiceId,
  createLedgerServiceOwnership,
} from '../../lib/db/tables/ledger-service-lifecycle.js';
import {
  preflightApplicationStateStoreIdentity,
  resolveApplicationStateWriteBinding,
} from '../application-state-readiness.js';
import { localActivityWorkerGuard } from '../activity-worker-guard.js';
import { localSessionEndpointsAbsent } from '../local-service-session.js';
import { readOperatorJsonObjectFile } from '../operator/json-document-file.js';

/**
 * @typedef {{file: string, enroll: boolean}} LocalSupervisorRequest
 * @typedef {{machine: string, boot: string, parent: string}} Host
 * @typedef {import('../../lib/db/tables/coordinator-authority.js').CoordinatorAuthoritySnapshot} Authority
 * @typedef {import('../../lib/db/tables/application-state-readiness.js').ApplicationStateReadinessRecord} Readiness
 * @typedef {ReturnType<typeof import('../operator/execution-ledger-store.js').resolveExecutionLedgerStoreConfiguration>} Configuration
 * @typedef {ReturnType<typeof import('../application-state-store.js').resolveApplicationStateStoreConfiguration>} Destination
 * @typedef {{db: import('../../lib/db/base.js').DBClient, tableName: string, adapterName: import('../../lib/config/db.js').DBAdapterName, controlPath: string, sessionPath: string, readOnly: boolean}} Control
 */

// A caller-provided snapshot must never turn an ordinary acquisition into
// automatic takeover. The one-shot capability is tied to the held DB facade.
/** @type {WeakMap<Authority, {context: Control, parentPid: number}>} */
const inspected = new WeakMap();

/**
 * @param {Authority} predecessor - Exact object returned from inspection.
 * @param {object} context - Still-held writable control context.
 * @returns {Authority} - One-time full predecessor CAS guard.
 */
export function consumeSupervisedPredecessor(predecessor, context) {
  const proof = inspected.get(predecessor);
  if (!proof || proof.context !== context || proof.parentPid !== process.ppid) {
    refuse();
  }
  inspected.delete(predecessor);
  return predecessor;
}

/** @returns {never} - Always require inspected recovery on ambiguity. */
function refuse() {
  throw new Error('Local supervisor proof is unavailable.');
}

/**
 * @param {unknown} value - Fixed-order local identity or witness.
 * @returns {string} - Private comparison token, never operator output.
 */
function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/**
 * The file checksum detects torn writes, but cannot authorize an edited file.
 * Bind every physical observation, including a null group, to the exact
 * authority version in LMDB before giving the worker or helper permission.
 * @param {Record<string, any>} witness - Physical state excluding the authority snapshot.
 * @param {Authority} authority - Same coordinator throughout a session.
 * @param {number} version - Version that will retain this binding.
 * @returns {string} - Opaque durable renewal identity.
 */
function witnessId(witness, authority, version) {
  return `local-supervised:${digest([authority.authorityId, version, witness])}`;
}

/**
 * Release replaces the last renewal ID. Preserve the binding to the final
 * published witness, including its exact ACTIVE snapshot, across that write.
 * @param {Record<string, any>} record - Last published profile record.
 * @returns {string} - Stable release request for this record only.
 */
function releaseId(record) {
  return `local-supervised:release:${digest(record)}`;
}

/**
 * @param {string} executable - Fixed system executable.
 * @param {string[]} args - Fixed query.
 * @returns {string} - Bounded local observation.
 */
function query(executable, args) {
  return execFileSync(executable, args, {
    env: { LC_ALL: 'C', TZ: 'UTC', PATH: '' },
    encoding: 'utf8',
    timeout: 3000,
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

/**
 * A machine token alone is insufficient: PID probes must be made in the
 * original boot and PID namespace, under the same supervising parent. Return
 * the parent PID that was checked, for live comparison only. Reading it again
 * could select a reaper that adopted this process after the check.
 * @returns {{host: Host, parentPid: number}} - Persistable local scope and its live parent.
 */
function observeHost() {
  let host;
  let boot;
  let namespace = 'host';
  const parent = process.ppid;
  if (process.platform === 'darwin') {
    const hardware = query('/usr/sbin/ioreg', [
      '-rd1',
      '-c',
      'IOPlatformExpertDevice',
    ]);
    host = /"IOPlatformUUID"\s*=\s*"([a-fA-F0-9-]+)"/.exec(hardware)?.[1];
    boot = query('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid']);
  } else if (process.platform === 'linux') {
    host = readFileSync('/etc/machine-id', 'utf8').trim();
    boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    namespace = readlinkSync('/proc/self/ns/pid');
    if (!/^pid:\[[1-9]\d*\]$/.test(namespace)) refuse();
  } else {
    refuse();
  }
  const uuid =
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
  if (
    !host ||
    !(process.platform === 'darwin' ? uuid : /^[a-f0-9]{32}$/).test(host) ||
    !uuid.test(boot) ||
    /^[0-]+$/.test(host) ||
    /^[0-]+$/.test(boot) ||
    parent < 1
  ) {
    refuse();
  }
  const supervisor = query('/bin/ps', [
    '-p',
    String(parent),
    '-o',
    'lstart=',
    '-o',
    'comm=',
  ]);
  if (!supervisor || process.ppid !== parent) refuse();
  return {
    host: {
      machine: digest([process.platform, host, namespace, process.geteuid?.()]),
      boot: digest(boot),
      parent: digest([parent, supervisor]),
    },
    parentPid: parent,
  };
}

/**
 * @param {string} file - Pinned directory or LMDB data.
 * @param {boolean} directory - Require a directory rather than a file.
 * @returns {string} - Physical file identity through the canonical path.
 */
function pin(file, directory) {
  const stats = lstatSync(file, { bigint: true });
  if (
    stats.uid !== BigInt(process.geteuid?.() ?? -1) ||
    (stats.mode & 0o077n) !== 0n ||
    (directory ? !stats.isDirectory() : !stats.isFile() || stats.nlink !== 1n)
  ) {
    refuse();
  }
  return digest([realpathSync(file), String(stats.dev), String(stats.ino)]);
}

/**
 * @param {string} path - Exact local store facade path.
 * @returns {string} - Volume and file identity. No creation or lock reopening.
 */
function pinStore(path) {
  const root = join(path, 'lmdb');
  return digest([
    pin(root, true),
    pin(join(root, 'data.mdb'), false),
    digest(readLmdbHolderLockIdentity(realpathSync(root))),
  ]);
}

/**
 * An interrupted write leaves the prior complete proof or a complete new
 * proof. A new authority cannot use its predecessor's file. A helper cannot
 * receive its launch lease before the new group is durably recorded.
 * @param {string} file - Private operator-selected profile.
 * @param {Record<string, any>} record - Current process and authority.
 * @param {boolean} create - Enrollment must never overwrite a file.
 */
function publish(file, record, create) {
  const temporary = join(dirname(file), `.wharfie-${randomUUID()}`);
  const bytes = JSON.stringify({ record, checksum: digest(record) });
  if (Buffer.byteLength(bytes) > 4096) refuse();
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (create) linkSync(temporary, file);
    else renameSync(temporary, file);
  } catch (error) {
    unlinkSync(temporary);
    throw error;
  }
  if (create) unlinkSync(temporary);
  const parent = openSync(dirname(file), 'r');
  try {
    fsyncSync(parent);
  } finally {
    closeSync(parent);
  }
}

/**
 * @param {number} target - Positive PID or negative process group.
 * @returns {boolean} - Only an affirmative kernel absence observation.
 */
function gone(target) {
  try {
    process.kill(target, 0);
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'ESRCH';
  }
  return false;
}

/**
 * Separate boot from physical death. An unobserved reboot also loses the
 * supervising process: require inspection instead of trusting a fresh parent.
 * @param {Record<string, any>} record - Validated private witness.
 * @param {Host} current - Observed OS scope.
 * @param {(target: number) => boolean} [absent] - Conservative process probe.
 * @returns {boolean} - Whether the resident is gone and any group ID is safe to probe.
 */
function stoppedResident(record, current, absent = gone) {
  return (
    record.machine === current.machine &&
    record.boot === current.boot &&
    record.parent === current.parent &&
    Number.isSafeInteger(record.pid) &&
    record.pid > 1 &&
    record.pid <= 0x7fffffff &&
    absent(record.pid) &&
    (record.group === null ||
      (Number.isSafeInteger(record.group) &&
        record.group > 1 &&
        record.group <= 0x7fffffff))
  );
}

/**
 * @param {Record<string, any>} record - Validated private witness.
 * @param {Host} current - Observed OS scope.
 * @param {(target: number) => boolean} [absent] - Conservative process probe.
 * @returns {boolean} - Whether both the resident and its entire group are gone.
 */
export function stoppedSupervisedOwner(record, current, absent = gone) {
  return (
    stoppedResident(record, current, absent) &&
    (record.group === null || absent(-record.group))
  );
}

/**
 * Preflight before opening any writable store. The profile is a private
 * operational witness, not a replacement token. Only compare the durable
 * authority and ownership after taking the native exclusive holder lock.
 * @param {{request: LocalSupervisorRequest, identity: {appId: string, revisionId: string, manifest: Record<string, any>}, configuration: Configuration, destination: Destination}} options - Packaged worker inputs.
 * @returns {Promise<{inspect: (context: Control) => Promise<Authority | undefined>, arm: (authority: Authority, readiness: Readiness, owner: Readonly<Record<string, any>>) => Promise<void>}>} - One resident's startup checks.
 */
export async function openLocalResidentSupervision(options) {
  const { configuration, destination, identity } = options;
  const { file, enroll } = options.request;
  const { appId, revisionId } = identity;
  const layout = getLocalAppStorageLayout();
  const activities = Object.values(identity.manifest.activities || {});
  if (
    !isAbsolute(file) ||
    !layout ||
    layout.appId !== appId ||
    configuration.adapterName !== 'lmdb' ||
    configuration.controlPath !== layout.controlPath ||
    configuration.payloadPath !== layout.payloadPath ||
    configuration.sessionPath !== layout.sessionPath ||
    configuration.tableName !== layout.executionLedgerTable ||
    destination.adapterName !== 'lmdb' ||
    destination.storePath !== layout.applicationStatePath ||
    !activities.length ||
    activities.some((activity) => !activity.uncertainty)
  ) {
    refuse();
  }
  const { host, parentPid } = observeHost();
  const scope = digest([
    appId,
    revisionId,
    realpathSync(process.execPath),
    layout.dataRoot,
    file,
    pin(dirname(file), true),
  ]);
  if (enroll && lstatSync(file, { throwIfNoEntry: false })) refuse();
  /** @type {ReturnType<typeof createCoordinatorAuthority> | undefined} */
  let authorities;
  const volume = () =>
    digest([
      pinStore(layout.controlPath),
      pinStore(layout.applicationStatePath),
    ]);
  const previous = enroll
    ? undefined
    : await readOperatorJsonObjectFile(file, 'supervisor profile', {
        privateFile: true,
      });
  const prior = previous?.record;
  if (
    !enroll &&
    (!prior ||
      previous?.checksum !== digest(prior) ||
      prior.version !== 1 ||
      prior.scope !== scope ||
      prior.machine !== host.machine ||
      prior.boot !== host.boot ||
      prior.parent !== host.parent ||
      prior.volume !== volume())
  ) {
    refuse();
  }
  return {
    async inspect(context) {
      if (
        context.readOnly ||
        context.adapterName !== 'lmdb' ||
        context.controlPath !== layout.controlPath ||
        context.sessionPath !== layout.sessionPath ||
        context.tableName !== layout.executionLedgerTable ||
        authorities
      ) {
        refuse();
      }
      const store = { db: context.db, tableName: context.tableName };
      authorities = createCoordinatorAuthority(store);
      const current = await authorities.get({ appId });
      if (enroll) {
        if (current?.status === 'ACTIVE') refuse();
        return;
      }
      if (!current || prior.volume !== volume() || !prior.authority) refuse();
      const { authority, ...witness } = prior;
      const released = current.status === 'RELEASED';
      if (
        authority.status !== 'ACTIVE' ||
        current.authorityId !== authority.authorityId ||
        (released
          ? current.recordVersion !== authority.recordVersion + 1 ||
            current.lastRequestId !== releaseId(prior)
          : digest(current) !== digest(authority) ||
            current.lastRequestId !==
              witnessId(witness, current, current.recordVersion))
      ) {
        refuse();
      }
      const readiness = await createApplicationStateReadinessStore(store).get({
        appId,
      });
      if (
        readiness?.status !== 'ADOPTED' ||
        readiness.record_digest !== prior.readinessId
      ) {
        refuse();
      }
      const retained = await resolveApplicationStateWriteBinding({
        appId,
        controlContext: context,
        applicationStateContext: destination,
        expectedStoreId: readiness.store_id,
      });
      if (!retained?.destinationAuthorityFloor) refuse();
      const adopted = applicationStateReadinessAuthority(readiness);
      await preflightApplicationStateStoreIdentity({
        appId,
        configuration: destination,
        controlContext: context,
        expectedStoreId: readiness.store_id,
        coordinatorAuthority: adopted,
        destinationAuthorityFloor: retained.destinationAuthorityFloor,
      });
      const serviceId = createLedgerServiceId({ appId });
      const owner = await createLedgerServiceOwnership(store).getOwnership({
        serviceId,
      });
      if (
        (released
          ? owner !== null
          : owner?.ownerKind !== 'resident' ||
            owner.sessionId !== current.coordinatorId ||
            digest(owner) !== prior.ownerId) ||
        adopted.coordinatorId !== current.coordinatorId ||
        adopted.authorityId !== current.authorityId ||
        adopted.epoch !== current.epoch
      ) {
        refuse();
      }
      // The surviving parent can replace a killed worker before its helper
      // group finishes lease-EOF shutdown. Wait only for that exact group
      // after proving the resident is gone, never for a live resident.
      if (!released && prior.group !== null) {
        if (!stoppedResident(prior, host)) refuse();
        await confirmGroupExit(prior.group, { parentPid });
        if (prior.volume !== volume()) refuse();
      }
      if (
        !stoppedSupervisedOwner(prior, host) ||
        !(await localSessionEndpointsAbsent({
          serviceId,
          sessionId: current.coordinatorId,
          sessionRoot: context.sessionPath,
        })) ||
        process.ppid !== parentPid
      ) {
        refuse();
      }
      if (released) return;
      inspected.set(current, { context, parentPid });
      return current;
    },
    async arm(authority, readiness, owner) {
      const guard = localActivityWorkerGuard.getStore();
      const store = authorities;
      if (
        !guard ||
        !store ||
        authority.appId !== appId ||
        owner.appId !== appId ||
        owner.ownerKind !== 'resident' ||
        owner.sessionId !== authority.coordinatorId ||
        readiness.status !== 'ADOPTED' ||
        readiness.authority_id !== authority.authorityId ||
        process.ppid !== parentPid
      ) {
        refuse();
      }
      const session = {
        version: 1,
        scope,
        ...host,
        volume: volume(),
        // A released ownership row can be claimed again with the same
        // session ID. Bind the full claim, including generation and times.
        ownerId: digest(owner),
        readinessId: readiness.record_digest,
        pid: process.pid,
      };
      let current = authority;
      /** @param {number | null} group - Last group, null before first launch. */
      const bind = async (group) => {
        guard.signal.throwIfAborted();
        if (process.ppid !== parentPid) refuse();
        const witness = { ...session, group };
        // Advance the exact durable record before replacing the group pin.
        // Restoring a stale profile from this same session must fail closed.
        // Record version, never heartbeat age, establishes the ordering.
        const renewal = await store.renewRecordVersion({
          observedAuthority: current,
          requestId: witnessId(witness, current, current.recordVersion + 1),
          observedAt: Date.now(),
        });
        current = renewal.authority;
        guard.signal.throwIfAborted();
        if (process.ppid !== parentPid) refuse();
        const record = { ...witness, authority: current };
        publish(file, record, enroll && group === null);
        guard.supervisedReleaseId = releaseId(record);
      };
      await bind(null);
      guard.supervisorAttached = () => process.ppid === parentPid;
      // One helper at a time, replaced only after confirming group exit.
      // Retaining the last group is conservative in the face of PID reuse.
      guard.beforeHelperStart = bind;
    },
  };
}
