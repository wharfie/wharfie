/* eslint-disable jsdoc/require-param, jsdoc/require-param-description, jsdoc/require-returns, jsdoc/require-returns-description -- Internal acceptance host operations use compact typed helpers with fixed commands. */

import assert from 'node:assert/strict';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { assertDomainSeparatedSha256Id } from '../src/core/runtime/content-id.js';
import { createDeploymentOpenSshTransport } from '../src/core/runtime/deployment-openssh-transport.js';
import { readDeploymentSshHostKey } from '../src/core/runtime/deployment-ssh-host-key.js';
import { createDeploymentSshIdentityStore } from '../src/core/runtime/deployment-ssh-identity.js';
import {
  SINGLE_NODE_BOOTSTRAP_IDENTITY_PATH,
  createSingleNodeCloudInit,
} from '../src/core/runtime/single-node-cloud-init.js';
import {
  getSingleNodeDeploymentCurrentRelease,
  getSingleNodeDeploymentEffectiveDesired,
  validateSingleNodeDeploymentJournal,
} from '../src/core/runtime/single-node-deployment-journal.js';
import {
  getSingleNodeRemoteArtifactPaths,
  validateSingleNodeRemoteServiceIdentity,
} from '../src/core/runtime/single-node-remote-activation.js';
import { SINGLE_NODE_RUNTIME_ACCOUNT } from '../src/core/runtime/single-node-runtime-account.js';
import {
  createLocalAppStorageLayout,
  resolveStableLocalAppDataRoot,
} from '../src/core/runtime/local-app-storage.js';
import { runLiveDeploymentProcess } from './live-deployment-package.js';
import { rebootLiveDeploymentInChild } from './live-deployment-reboot-child.js';
import {
  LIVE_DEPLOYMENT_GUEST_MAINTENANCE_PROBE,
  decodeLiveDeploymentGuestMaintenance,
  liveDeploymentGuestMaintenanceArguments,
} from './live-deployment-guest-maintenance.js';

const MAX_BYTES = 256 * 1024;
export const LIVE_DEPLOYMENT_HOST_FAULT_STAGES = Object.freeze([
  'initialize-scope',
  'initialize-ssh-identity',
  'initialize-bootstrap-binding',
  'initialize-host-pin',
  'initialize-transport',
  'observe-bootstrap',
  'observe-boot-id',
  'observe-runtime-uid',
  'observe-artifact-digest',
  'observe-service-status',
  'observe-service-identity',
  'observe-process',
  'operation',
]);
export const LIVE_DEPLOYMENT_HOST_FAULT_CODES = Object.freeze([
  'assertion',
  'invalid-json',
  'command-failed',
  'aborted',
  'unexpected-error',
]);
const BOOT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RUN_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const BOOT_PATH = '/proc/sys/kernel/random/boot_id';

// Shell source is fixed. All variable data crosses as separate POSIX argv.
// Noclobber rejects existing files and symlinks; the acceptance owns this path.
const STAGE = 'set -eu; umask 077; set -C; /usr/bin/cat > "$1"';
const MARKERS =
  'set -eu; test ! -L "$1"; if test -f "$1"; then /usr/bin/cat -- "$1"; else test ! -e "$1"; fi';
const STAGE_SOAK = `set -eu
umask 077
test ! -L "$1"
if test -e "$1"; then
  test -f "$1"
  test "$(/usr/bin/stat -c %u "$1")" = "$(/usr/bin/id -u)"
else
  set -C
  /usr/bin/cat > "$1"
fi
/usr/bin/cat -- "$1"
`;
const SOAK_MARKER_AUDIT = `set -eu
index=1
while test "$index" -le "$2"; do
  file="$1$(printf '%04d' "$index").txt.activities.jsonl"
  test ! -L "$file"
  test -f "$file"
  test "$(/usr/bin/stat -c %u "$file")" = "$3"
  test "$(/usr/bin/stat -c %s "$file")" -le 16384
  /usr/bin/sha256sum -- "$file"
  index=$((index + 1))
done
`;
// One summary per fixed account-owned tree; du neither follows links nor crosses
// filesystems. The transport deadline bounds traversal even on a damaged host.
const RESOURCES = `set -eu
export LC_ALL=C
test "$(/usr/bin/cat /proc/sys/kernel/random/boot_id)" = "$1"
test "$(/usr/bin/stat -c %u /proc/"$2")" = "$4"
/usr/bin/cat /proc/"$2"/stat
/usr/bin/grep -E '^Rss(Anon|File|Shmem):' /proc/"$2"/status
/usr/bin/getconf PAGESIZE
/usr/bin/getconf CLK_TCK
for root in /home /home/wharfie /home/wharfie/.local /home/wharfie/.local/share /home/wharfie/.local/share/wharfie-nodejs /home/wharfie/.local/share/wharfie-nodejs/applications "$5" "$6" "$6/control" "$7"; do
  test ! -L "$root"
  test -d "$root"
done
for root in /home/wharfie "$5" "$6" "$7"; do
  /usr/bin/du -sx -B1 -- "$root"
done
/usr/bin/df -B1 --output=size,avail -- /home/wharfie
LC_ALL=C /usr/bin/journalctl --user --disk-usage --no-pager
test "$(/usr/bin/cat /proc/sys/kernel/random/boot_id)" = "$1"
stat=$(/usr/bin/cat /proc/"$2"/stat)
fields=\${stat##*) }
set -- "$3" $fields
test "\${21}" = "$1"
`;
const PROCESS = `set -eu
if owner=$(/usr/bin/stat -c %u /proc/"$1" 2>/dev/null) && stat=$(/usr/bin/cat /proc/"$1"/stat 2>/dev/null); then
  printf '%s\\n%s\\n' "$owner" "$stat"
elif test ! -d /proc/"$1"; then
  printf 'absent\\n'
else
  exit 1
fi
`;
// The final effect addresses the systemd unit, avoiding an unrelated reused PID.
const KILL = `set -eu
test "$(/usr/bin/cat /proc/sys/kernel/random/boot_id)" = "$1"
test "$(/usr/bin/id -u)" = "$5"
test "$(/usr/bin/stat -c %u /proc/"$2")" = "$5"
stat=$(/usr/bin/cat /proc/"$2"/stat)
fields=\${stat##*) }
set -- "$1" "$2" "$3" "$4" "$5" $fields
test "\${25}" = "$3"
test "$(/usr/bin/systemctl --user show --property=MainPID --value "$4")" = "$2"
/usr/bin/systemctl --user kill --kill-whom=main --signal=KILL "$4"
`;

/** Classify without retaining an exception message or remote output. @param {unknown} error */
function hostFaultCode(error) {
  const value = /** @type {Record<string, any>|null|undefined} */ (error);
  if (value?.diagnostic?.aborted === true || value?.name === 'AbortError')
    return 'aborted';
  if (value?.code === 'ERR_ASSERTION') return 'assertion';
  if (value?.name === 'SyntaxError') return 'invalid-json';
  if (
    Number.isSafeInteger(value?.diagnostic?.status) ||
    value?.diagnostic?.timedOut === true ||
    value?.diagnostic?.spawnError === true
  )
    return 'command-failed';
  return 'unexpected-error';
}

/**
 * Keep a fixed failing boundary while outer guards discard all raw details.
 * @template T
 * @param {string} stage
 * @param {() => Promise<T>|T} operation
 * @returns {Promise<T>}
 */
async function hostBoundary(stage, operation) {
  try {
    return await operation();
  } catch (error) {
    const value = /** @type {Record<string, any>|null|undefined} */ (error);
    throw Object.assign(new Error('Live host operation failed.'), {
      diagnostic: {
        ...value?.diagnostic,
        hostFaultStage: stage,
        hostFaultCode: hostFaultCode(error),
      },
    });
  }
}

/**
 * Keep raw remote output and provider diagnostics out of retained failures.
 * @template T
 * @param {string} phase
 * @param {() => Promise<T>} operation
 * @returns {Promise<T>}
 */
async function guarded(phase, operation) {
  const started = performance.now();
  try {
    return await operation();
  } catch (error) {
    const source =
      error !== null && typeof error === 'object' && 'diagnostic' in error
        ? /** @type {Record<string, any>} */ (error.diagnostic)
        : null;
    throw Object.assign(new Error(`Live deployment failed during ${phase}.`), {
      diagnostic: {
        phase,
        command: phase === 'host-reboot' ? 'node' : 'ssh',
        durationMs: Math.round(performance.now() - started),
        status: Number.isSafeInteger(source?.status) ? source?.status : null,
        signal:
          typeof source?.signal === 'string' &&
          /^SIG[A-Z0-9]{1,16}$/.test(source.signal)
            ? source.signal
            : null,
        timedOut: source?.timedOut === true,
        aborted: source?.aborted === true,
        outputLimitExceeded: source?.outputLimitExceeded === true,
        spawnError: source?.spawnError === true,
        stdinError: source?.stdinError === true,
        retryable: source?.retryable === true,
        hostFaultStage: LIVE_DEPLOYMENT_HOST_FAULT_STAGES.includes(
          source?.hostFaultStage,
        )
          ? source?.hostFaultStage
          : phase === 'host-initialize'
            ? 'initialize-scope'
            : 'operation',
        hostFaultCode: LIVE_DEPLOYMENT_HOST_FAULT_CODES.includes(
          source?.hostFaultCode,
        )
          ? source?.hostFaultCode
          : hostFaultCode(error),
      },
    });
  }
}

/**
 * Decode a bounded object, never falling back to raw text in an error.
 * @param {Buffer} bytes
 * @returns {Record<string, any>}
 */
function json(bytes) {
  assert.ok(bytes.byteLength <= MAX_BYTES);
  const value = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(bytes),
  );
  assert.ok(value && typeof value === 'object' && !Array.isArray(value));
  return value;
}

/** Compare JSON evidence independently of validators' null prototypes. @param {unknown} actual @param {unknown} expected */
function sameJson(actual, expected) {
  assert.deepEqual(
    JSON.parse(JSON.stringify(actual)),
    JSON.parse(JSON.stringify(expected)),
  );
}

/** @param {Buffer} bytes @param {number} pid */
function processIdentity(bytes, pid) {
  const probe = bytes.toString('utf8');
  if (probe === 'absent\n') return null;
  const newline = probe.indexOf('\n');
  assert.ok(newline > 0);
  const uid = Number(probe.slice(0, newline));
  assert.ok(Number.isSafeInteger(uid) && uid >= 0);
  const stat = probe.slice(newline + 1);
  assert.ok(stat.startsWith(`${pid} (`));
  const fields = stat
    .slice(stat.lastIndexOf(') ') + 2)
    .trim()
    .split(/\s+/);
  assert.ok(fields.length >= 20 && /^[0-9]{1,20}$/.test(fields[19]));
  return { uid, pid, startTicks: fields[19] };
}

/**
 * Fixed operations against the exact acceptance journal and pinned SSH host.
 * Every public operation verifies the immutable bootstrap before guest access.
 * A target selector observes uploaded in-flight bytes without granting faults
 * or fixture writes before the controller commits that release.
 * @param {Record<string, any>} input
 * @param {Record<string, any>} [dependencies]
 */
export async function createLiveDeploymentHost(input, dependencies = {}) {
  return await guarded('host-initialize', async () => {
    const { state, dataRoot, env, signal } = input;
    // A tick can expire between commands, including after a successful response.
    // Retain only cancellation metadata, never the caller's abort reason.
    const checkActive = () => {
      if (signal?.aborted) {
        throw Object.assign(new Error('Live host operation was aborted.'), {
          diagnostic: { aborted: true },
        });
      }
    };
    checkActive();
    const journal = validateSingleNodeDeploymentJournal(input.journal);
    const selection = input.release ?? 'current';
    assert.ok(['current', 'target'].includes(selection));
    const current = getSingleNodeDeploymentCurrentRelease(journal);
    const release =
      selection === 'target' ? journal.release.transition?.target : current;
    assert.ok(
      path.isAbsolute(dataRoot) && current && release && journal.sshHost,
    );
    if (selection === 'target')
      assert.ok(
        ['update', 'rollback'].includes(journal.release.transition.kind),
      );
    const desired =
      selection === 'target'
        ? release.desired
        : getSingleNodeDeploymentEffectiveDesired(journal);
    assert.equal(journal.phase, 'active');
    assert.match(state.runId, RUN_ID);
    assert.equal(state.deploymentId, `acceptance-${state.runId}`);
    assert.equal(desired.intent.deployment.id, state.deploymentId);
    assert.equal(journal.deploymentInstanceId, state.deploymentInstanceId);
    assert.equal(desired.desiredRevisionId, state.desiredRevisionId);
    assert.equal(desired.intent.appId, state.appId);
    assert.equal(desired.intent.provider.kind, state.provider);
    assert.equal(desired.artifact.artifactId, state.guestArtifactId);
    assert.equal(desired.artifact.revisionId, state.guestRevisionId);
    assert.deepEqual(release.desired, desired);
    const expectedPath = `/home/wharfie/live-acceptance-${state.runId}.txt`;
    /** @param {string} inputPath */
    const assertSoakPath = (inputPath) => {
      assert.equal(selection, 'current');
      const prefix = `/home/wharfie/live-acceptance-${state.runId}-soak-`;
      assert.ok(typeof inputPath === 'string' && inputPath.startsWith(prefix));
      const suffix = inputPath.slice(prefix.length);
      assert.match(suffix, /^[0-9]{4}\.txt$/);
      const sequence = Number(suffix.slice(0, 4));
      assert.ok(sequence >= 1 && sequence <= 300);
    };
    const run = dependencies.run ?? runLiveDeploymentProcess;
    const runProcess = {
      /** @param {Record<string, any>} request */
      async run(request) {
        checkActive();
        const result = await run({
          file: request.file,
          args: request.args,
          cwd: dataRoot,
          env: request.environment,
          timeoutMs: request.timeoutMilliseconds,
          signal,
          phase: 'host-ssh',
          ...(request.stdin === null
            ? {}
            : { stdin: request.stdin.toString('utf8') }),
        });
        checkActive();
        assert.ok(
          Buffer.byteLength(result.stdout) <= request.maximumStdoutBytes,
        );
        assert.ok(
          Buffer.byteLength(result.stderr) <= request.maximumStderrBytes,
        );
        return {
          status: /** @type {const} */ ('exited'),
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: Buffer.from(result.stdout),
          stderr: Buffer.from(result.stderr),
        };
      },
    };
    const identity = await hostBoundary('initialize-ssh-identity', () =>
      (
        dependencies.readIdentity ??
        (async () =>
          await createDeploymentSshIdentityStore({
            root: path.join(dataRoot, 'single-node-deployment-ssh', 'v1'),
            runProcess,
          }).readIdentity({
            deploymentInstanceId: journal.deploymentInstanceId,
            incarnationId: journal.incarnationId,
          }))
      )(),
    );
    checkActive();
    const cloudInit = await hostBoundary('initialize-bootstrap-binding', () => {
      const value = createSingleNodeCloudInit({
        deploymentInstanceId: journal.deploymentInstanceId,
        incarnationId: journal.incarnationId,
        publicKey: identity.publicKey,
        publicKeyFingerprint: identity.publicKeyFingerprint,
      });
      sameJson(value.digest, journal.providerIntent.intent.cloudInitDigest);
      return value;
    });
    checkActive();
    await hostBoundary('initialize-host-pin', async () => {
      const hostKey = await (
        dependencies.readHostKey ?? readDeploymentSshHostKey
      )({
        address: journal.sshHost.address,
        knownHostsPath: identity.knownHostsPath,
      });
      sameJson(hostKey, journal.sshHost);
    });
    checkActive();
    const transport = await hostBoundary('initialize-transport', () =>
      (dependencies.createTransport ?? createDeploymentOpenSshTransport)({
        address: journal.sshHost.address,
        privateKeyPath: identity.privateKeyPath,
        knownHostsPath: identity.knownHostsPath,
        runProcess,
      }),
    );
    checkActive();
    const remotePath =
      selection === 'target'
        ? getSingleNodeRemoteArtifactPaths(desired, journal.incarnationId)
            .remoteArtifactPath
        : release.activation.artifact.remotePath;
    /** @param {string[]} argv @param {Buffer|null} [stdin] @param {number} [timeoutMilliseconds] */
    const remote = async (argv, stdin = null, timeoutMilliseconds = 30_000) => {
      checkActive();
      const result = await transport.runRemoteArgv({
        argv,
        stdin,
        timeoutMilliseconds,
        maximumStdoutBytes: MAX_BYTES,
        maximumStderrBytes: 8192,
      });
      checkActive();
      assert.equal(result.status, 'exited');
      assert.equal(result.exitCode, 0);
      assert.ok(!result.timedOut && result.signal === null);
      assert.ok(
        Buffer.isBuffer(result.stdout) && result.stdout.length <= MAX_BYTES,
      );
      return /** @type {Buffer} */ (result.stdout);
    };
    const bootstrap = async () => {
      const actual = json(
        await remote([
          '/usr/bin/cat',
          '--',
          SINGLE_NODE_BOOTSTRAP_IDENTITY_PATH,
        ]),
      );
      sameJson(actual, cloudInit.bootstrapIdentity);
    };
    const serviceStatus = async () => {
      if (selection === 'target') {
        await hostBoundary('observe-artifact-digest', async () => {
          const digest = await remote(['/usr/bin/sha256sum', '--', remotePath]);
          const expectedHex = Buffer.from(
            desired.artifact.byteDigest.value,
            'base64url',
          ).toString('hex');
          assert.equal(
            digest.toString('utf8'),
            `${expectedHex}  ${remotePath}\n`,
          );
        });
      }
      const service = await hostBoundary('observe-service-status', async () =>
        json(
          await remote([remotePath, 'wharfie', 'service', 'status', '--json']),
        ),
      );
      await hostBoundary('observe-service-identity', () => {
        validateSingleNodeRemoteServiceIdentity(service, desired);
        assert.ok(
          Number.isSafeInteger(service.systemd.mainPid) &&
            service.systemd.mainPid >= 0,
        );
      });
      return service;
    };
    const observe = async () =>
      await guarded('host-observe', async () => {
        await hostBoundary('observe-bootstrap', bootstrap);
        const bootId = await hostBoundary('observe-boot-id', async () => {
          const value = (await remote(['/usr/bin/cat', '--', BOOT_PATH]))
            .toString('utf8')
            .trim();
          assert.match(value, BOOT_ID);
          return value;
        });
        const uid = await hostBoundary('observe-runtime-uid', async () => {
          const value = Number(
            (await remote(['/usr/bin/id', '-u'])).toString('utf8').trim(),
          );
          assert.equal(value, SINGLE_NODE_RUNTIME_ACCOUNT.uid);
          return value;
        });
        const service = await serviceStatus();
        const pid = service.systemd.mainPid;
        const identity = await hostBoundary('observe-process', async () => {
          if (pid === 0) return null;
          const process = processIdentity(
            await remote([
              '/bin/sh',
              '-c',
              PROCESS,
              'wharfie-live-acceptance',
              String(pid),
            ]),
            pid,
          );
          if (process === null) {
            throw Object.assign(new Error('Resident observation changed.'), {
              diagnostic: { retryable: true },
            });
          }
          assert.equal(process.uid, uid);
          return { pid, startTicks: process.startTicks };
        });
        await hostBoundary('observe-boot-id', async () => {
          const finalBootId = (await remote(['/usr/bin/cat', '--', BOOT_PATH]))
            .toString('utf8')
            .trim();
          assert.equal(finalBootId, bootId);
        });
        return {
          schemaVersion: 1,
          kind: 'wharfie.live-deployment.host',
          deploymentInstanceId: journal.deploymentInstanceId,
          incarnationId: journal.incarnationId,
          bootId,
          uid,
          artifactId: desired.artifact.artifactId,
          revisionId: desired.artifact.revisionId,
          service,
          process: identity,
        };
      });
    /** @param {Record<string, any>} before */
    const expectedObservation = async (before) => {
      const current = await observe();
      assert.equal(current.deploymentInstanceId, before.deploymentInstanceId);
      assert.equal(current.incarnationId, before.incarnationId);
      assert.equal(current.bootId, before.bootId);
      assert.equal(current.service.health, 'healthy');
      assert.deepEqual(current.process, before.process);
      assert.ok(current.process);
      return current;
    };
    return Object.freeze({
      observe,
      /** Sample numeric resource use without retaining process or journal text. */
      async observeResources() {
        return await guarded('host-observe-resources', async () => {
          assert.equal(selection, 'current');
          const before = await observe();
          assert.equal(before.service.health, 'healthy');
          assert.ok(before.process);
          const layout = createLocalAppStorageLayout({
            appId: state.appId,
            dataRoot: resolveStableLocalAppDataRoot({
              platform: 'linux',
              homeDirectory: '/home/wharfie',
            }),
          });
          const lines = (
            await remote([
              '/bin/sh',
              '-c',
              RESOURCES,
              'wharfie-live-soak-resources',
              before.bootId,
              String(before.process.pid),
              before.process.startTicks,
              String(before.uid),
              layout.appRoot,
              layout.stateRoot,
              layout.payloadPath,
            ])
          )
            .toString('utf8')
            .trim()
            .split('\n');
          assert.equal(lines.length, 13);
          const process = processIdentity(
            Buffer.from(`${before.uid}\n${lines[0]}\n`),
            before.process.pid,
          );
          assert.equal(process?.startTicks, before.process.startTicks);
          const fields = lines[0]
            .slice(lines[0].lastIndexOf(') ') + 2)
            .trim()
            .split(/\s+/);
          /** @param {string} value */
          const number = (value) => {
            assert.match(value, /^[0-9]{1,16}$/);
            const result = Number(value);
            assert.ok(Number.isSafeInteger(result) && result >= 0);
            return result;
          };
          // The total above counts file-backed pages (LMDB maps) with anonymous
          // memory; /proc/<pid>/status reports the parts in kB, in this order.
          const [
            residentRssAnonBytes,
            residentRssFileBytes,
            residentRssShmemBytes,
          ] = ['RssAnon', 'RssFile', 'RssShmem'].map((name, index) => {
            const match = new RegExp(`^${name}:\\s+([0-9]{1,16}) kB$`).exec(
              lines[index + 1],
            );
            assert.ok(match);
            return number(match[1]) * 1024;
          });
          const pageBytes = number(lines[4]);
          const clockTicksPerSecond = number(lines[5]);
          assert.ok(pageBytes > 0 && clockTicksPerSecond > 0);
          const trees = [
            '/home/wharfie',
            layout.appRoot,
            layout.stateRoot,
            layout.payloadPath,
          ].map((root, index) => {
            const line = lines[index + 6].split('\t');
            assert.equal(line.length, 2);
            assert.equal(line[1], root);
            return number(line[0]);
          });
          assert.equal(
            lines[10].trim().split(/\s+/).join(' '),
            '1B-blocks Avail',
          );
          const disk = lines[11].trim().split(/\s+/);
          assert.equal(disk.length, 2);
          const journal =
            /^Archived and active journals take up ([0-9]+(?:\.[0-9]+)?)([BKMGT]) in the file system\.$/.exec(
              lines[12],
            );
          assert.ok(journal);
          const userJournalBytesApprox = Math.round(
            Number(journal[1]) * 1024 ** 'BKMGT'.indexOf(journal[2]),
          );
          const result = {
            schemaVersion: 2,
            kind: 'wharfie.live-deployment.resources',
            bootId: before.bootId,
            pid: before.process.pid,
            startTicks: before.process.startTicks,
            residentRssBytes: number(fields[21]) * pageBytes,
            residentRssAnonBytes,
            residentRssFileBytes,
            residentRssShmemBytes,
            residentCpuTicks: number(fields[11]) + number(fields[12]),
            clockTicksPerSecond,
            homeBytes: trees[0],
            appBytes: trees[1],
            stateBytes: trees[2],
            payloadBytes: trees[3],
            diskTotalBytes: number(disk[0]),
            diskAvailableBytes: number(disk[1]),
            userJournalBytesApprox,
          };
          for (const value of Object.values(result)) {
            if (typeof value === 'number')
              assert.ok(Number.isSafeInteger(value) && value >= 0);
          }
          assert.ok(result.diskAvailableBytes <= result.diskTotalBytes);
          await expectedObservation(before);
          return result;
        });
      },
      /** @param {string} inputPath @param {string} bytes */
      async stageSoakInput(inputPath, bytes) {
        return await guarded('host-stage-soak-input', async () => {
          assertSoakPath(inputPath);
          assert.ok(
            typeof bytes === 'string' && Buffer.byteLength(bytes) <= 4096,
          );
          await bootstrap();
          const actual = await remote(
            ['/bin/sh', '-c', STAGE_SOAK, 'wharfie-live-soak-input', inputPath],
            Buffer.from(bytes),
          );
          assert.equal(actual.toString('utf8'), bytes);
          return { staged: true, bytes: Buffer.byteLength(bytes) };
        });
      },
      /** @param {string} inputPath */
      async readSoakMarkers(inputPath) {
        return await guarded('host-read-soak-markers', async () => {
          assertSoakPath(inputPath);
          await bootstrap();
          const bytes = await remote([
            '/bin/sh',
            '-c',
            MARKERS,
            'wharfie-live-soak-markers',
            `${inputPath}.activities.jsonl`,
          ]);
          assert.ok(bytes.length <= 16 * 1024);
          if (bytes.length === 0) return [];
          const lines = bytes.toString('utf8').trim().split('\n');
          assert.ok(lines.length <= 16);
          return lines.map((line) => json(Buffer.from(line)));
        });
      },
      /**
       * Independently audit every physical activity marker at the final boundary.
       * @param {number} count
       */
      async readSoakMarkerAudit(count) {
        return await guarded('host-audit-soak-markers', async () => {
          assert.equal(selection, 'current');
          assert.ok(Number.isSafeInteger(count) && count >= 1 && count <= 299);
          const prefix = `/home/wharfie/live-acceptance-${state.runId}-soak-`;
          await bootstrap();
          const lines = (
            await remote([
              '/bin/sh',
              '-c',
              SOAK_MARKER_AUDIT,
              'wharfie-live-soak-marker-audit',
              prefix,
              String(count),
              String(SINGLE_NODE_RUNTIME_ACCOUNT.uid),
            ])
          )
            .toString('utf8')
            .trim()
            .split('\n');
          assert.equal(lines.length, count);
          return lines.map((line, index) => {
            const selected = `${prefix}${String(index + 1).padStart(4, '0')}.txt.activities.jsonl`;
            assert.equal(line.slice(64), `  ${selected}`);
            const digest = line.slice(0, 64);
            assert.match(digest, /^[0-9a-f]{64}$/);
            return { sequence: index + 1, digest };
          });
        });
      },
      /**
       * Read the fixed world-readable package and reboot evidence as wharfie.
       * @param {number} startedAt
       */
      async readGuestMaintenance(startedAt) {
        return await guarded('host-guest-maintenance', async () => {
          assert.equal(selection, 'current');
          await bootstrap();
          return decodeLiveDeploymentGuestMaintenance(
            await remote([
              '/bin/sh',
              '-c',
              LIVE_DEPLOYMENT_GUEST_MAINTENANCE_PROBE,
              'wharfie-live-soak-guest-maintenance',
              ...liveDeploymentGuestMaintenanceArguments(),
            ]),
            startedAt,
          );
        });
      },
      /** @param {Record<string, any>} before */
      async killResident(before) {
        return await guarded('host-kill-resident', async () => {
          assert.equal(
            selection,
            'current',
            'In-flight target observations cannot authorize host faults.',
          );
          const current = await expectedObservation(before);
          assert.ok(current.process);
          await remote([
            '/bin/sh',
            '-c',
            KILL,
            'wharfie-live-acceptance',
            current.bootId,
            String(current.process.pid),
            current.process.startTicks,
            current.service.unit,
            String(current.uid),
          ]);
          const deadline = performance.now() + 30_000;
          const remaining = () => {
            const value = Math.floor(deadline - performance.now());
            assert.ok(value > 0, 'Killed resident exit was not confirmed.');
            return Math.min(30_000, value);
          };
          for (;;) {
            const bootId = (
              await remote(['/usr/bin/cat', '--', BOOT_PATH], null, remaining())
            )
              .toString('utf8')
              .trim();
            assert.equal(bootId, current.bootId);
            const previous = processIdentity(
              await remote(
                [
                  '/bin/sh',
                  '-c',
                  PROCESS,
                  'wharfie-live-acceptance',
                  String(current.process.pid),
                ],
                null,
                remaining(),
              ),
              current.process.pid,
            );
            if (
              previous === null ||
              previous.startTicks !== current.process.startTicks
            )
              break;
            await delay(Math.min(250, remaining()), undefined, { signal });
          }
          return {
            action: 'resident-killed',
            bootId: current.bootId,
            process: current.process,
            predecessorExited: true,
          };
        });
      },
      /** @param {Record<string, any>} before */
      async reboot(before) {
        return await guarded('host-reboot', async () => {
          assert.equal(
            selection,
            'current',
            'In-flight target observations cannot authorize host faults.',
          );
          await expectedObservation(before);
          return await (dependencies.reboot ?? rebootLiveDeploymentInChild)({
            journal,
            dataRoot,
            env,
            signal,
          });
        });
      },
      /** @param {string} runId */
      async inspectRun(runId) {
        return await guarded('host-inspect-run', async () => {
          assertDomainSeparatedSha256Id(runId, 'wfr', 'workflow runId');
          await bootstrap();
          return json(
            await remote([
              remotePath,
              'wharfie',
              'inspect',
              '--run-id',
              runId,
              '--json',
            ]),
          );
        });
      },
      /** @param {string} inputPath @param {string} bytes */
      async stageInput(inputPath, bytes) {
        return await guarded('host-stage-input', async () => {
          assert.equal(
            selection,
            'current',
            'In-flight target observations cannot authorize fixture writes.',
          );
          assert.equal(inputPath, expectedPath);
          assert.ok(
            typeof bytes === 'string' && Buffer.byteLength(bytes) <= 4096,
          );
          await bootstrap();
          await remote(
            ['/bin/sh', '-c', STAGE, 'wharfie-live-acceptance', expectedPath],
            Buffer.from(bytes),
          );
          assert.equal(
            (await remote(['/usr/bin/cat', '--', expectedPath])).toString(
              'utf8',
            ),
            bytes,
          );
          return { staged: true, bytes: Buffer.byteLength(bytes) };
        });
      },
      /** @param {string} inputPath */
      async readMarkers(inputPath) {
        return await guarded('host-read-markers', async () => {
          assert.equal(inputPath, expectedPath);
          await bootstrap();
          const bytes = await remote([
            '/bin/sh',
            '-c',
            MARKERS,
            'wharfie-live-acceptance',
            `${expectedPath}.activities.jsonl`,
          ]);
          assert.ok(bytes.byteLength <= 16 * 1024);
          if (bytes.byteLength === 0) return [];
          const lines = bytes.toString('utf8').trim().split('\n');
          assert.ok(lines.length <= 16);
          return lines.map((line) => json(Buffer.from(line)));
        });
      },
    });
  });
}
