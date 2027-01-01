import { execFileSync } from 'node:child_process';
import { createCanonicalJsonSha256Id } from '../contracts/content-id.js';

/**
 * Read only the audit session from the launchd security context. Never
 * forward a launchctl dump (which may contain private environment values).
 * @param {string} report - One process or GUI launchd domain.
 * @param {number} uid - Expected effective user.
 * @returns {number} - Verified audit session.
 */
function auditSession(report, uid) {
  const contexts = [
    ...report.matchAll(
      /^\tsecurity context = \{\n\t\tuid = (\d+)\n\t\tasid = (\d+)\n\t\}$/gm,
    ),
  ];
  const asid = Number(contexts[0]?.[2]);
  if (
    contexts.length !== 1 ||
    Number(contexts[0][1]) !== uid ||
    !Number.isSafeInteger(asid) ||
    asid <= 0 ||
    asid >= 0xffffffff
  ) {
    throw new Error('Unverified launchd audit session.');
  }
  return asid;
}

/**
 * A PID, launch time, worker epoch or build ID cannot identify a login.
 * Compare the process's own audit session with the current Aqua domain.
 * @param {{uid: number, boot: string, processDomain: string, guiDomain: string}} scope - OS observations.
 * @returns {string} - Opaque, private login token.
 */
export function macOSLoginSessionId({ uid, boot, processDomain, guiDomain }) {
  if (
    !Number.isSafeInteger(uid) ||
    uid <= 0 ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(boot) ||
    /^[0-]+$/.test(boot) ||
    !/^\ttype = pid$/m.test(processDomain) ||
    !/^\ttype = login$/m.test(guiDomain) ||
    !/^\tsession = Aqua$/m.test(guiDomain)
  ) {
    throw new Error('Expected a macOS GUI login.');
  }
  const asid = auditSession(processDomain, uid);
  if (asid !== auditSession(guiDomain, uid)) {
    throw new Error('Mismatched macOS GUI login.');
  }
  return createCanonicalJsonSha256Id({
    domain: 'wharfie:macos-login:v1',
    prefix: 'wls1',
    value: { uid, boot: boot.toLowerCase(), asid },
  });
}

/**
 * Resolve the worker's immutable login once at startup, before activation.
 * @returns {string} - Private session token, never provided by the application.
 */
export function readMacOSLoginSession() {
  const uid = process.geteuid?.();
  if (process.platform !== 'darwin' || !uid) {
    throw new Error('runAtLogin requires a macOS GUI user session.');
  }
  const read = (/** @type {string} */ file, /** @type {string[]} */ args) =>
    execFileSync(file, args, {
      env: { LC_ALL: 'C', PATH: '' },
      encoding: 'utf8',
      timeout: 3000,
      killSignal: 'SIGKILL',
      maxBuffer: 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  try {
    return macOSLoginSessionId({
      uid,
      boot: read('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid']).trim(),
      processDomain: read('/bin/launchctl', ['print', `pid/${process.pid}`]),
      guiDomain: read('/bin/launchctl', ['print', `gui/${uid}`]),
    });
  } catch {
    throw new Error(
      'runAtLogin could not confirm the current macOS GUI session.',
    );
  }
}
