import { spawnSync } from 'node:child_process';
import { check } from './issues.js';

/**
 * @typedef {{requirement: string, identifier: string, adHoc: boolean, entitlements: Record<string, any>}} Signature
 * @typedef {{verifySignature: (path: string, requirement?: string) => boolean, readSignature: (path: string) => Signature | null, readPropertyList: (bytes: Buffer) => Record<string, any>, osBuild: () => string}} SystemTools
 */

/**
 * Only fixed Apple tools that read a named file. None of them runs it, loads
 * a job or consults the privacy database.
 * @param {string} file - Absolute system tool.
 * @param {string[]} args - Literal arguments.
 * @param {Buffer} [input] - Private standard input.
 * @returns {{ok: boolean, stdout: string, stderr: string}} - Private result.
 */
function run(file, args, input) {
  const { status, error, stdout, stderr } = spawnSync(file, args, {
    input,
    encoding: 'utf8',
    env: { LC_ALL: 'C', PATH: '' },
    timeout: 60_000,
    killSignal: 'SIGKILL',
    maxBuffer: 8 * 1024 * 1024,
  });
  return { ok: status === 0 && !error, stdout, stderr };
}

/** @type {SystemTools} */
export const systemTools = {
  verifySignature(path, requirement) {
    return run('/usr/bin/codesign', [
      '--verify',
      '--strict',
      ...(requirement === undefined ? [] : [`-R=${requirement}`]),
      path,
    ]).ok;
  },

  readSignature(path) {
    const shown = run('/usr/bin/codesign', ['-d', '-r-', '--verbose=4', path]);
    if (!shown.ok) return null;
    const text = `${shown.stdout}\n${shown.stderr}`;
    // codesign prefixes a requirement it synthesized, such as a bare code
    // hash, with `# `. Compare the expression itself.
    const requirements = [...text.matchAll(/^(?:# )?designated => (.+)$/gm)];
    const identifier = /^Identifier=(.+)$/m.exec(text)?.[1];
    const entitlements = run('/usr/bin/codesign', [
      '-d',
      '--entitlements',
      '-',
      '--xml',
      path,
    ]);
    if (requirements.length !== 1 || !identifier || !entitlements.ok)
      return null;
    return {
      requirement: requirements[0][1],
      identifier,
      adHoc: /^Signature=adhoc$/m.test(text),
      entitlements: entitlements.stdout.trim()
        ? this.readPropertyList(Buffer.from(entitlements.stdout))
        : {},
    };
  },

  readPropertyList(bytes) {
    const { ok, stdout } = run(
      '/usr/bin/plutil',
      ['-convert', 'json', '-o', '-', '-'],
      bytes,
    );
    check(ok, 'job-unverified');
    const value = JSON.parse(stdout);
    check(
      value && typeof value === 'object' && !Array.isArray(value),
      'job-unverified',
    );
    return value;
  },

  osBuild() {
    const { ok, stdout } = run('/usr/bin/sw_vers', ['-buildVersion']);
    check(ok && /^[0-9A-Za-z]+$/.test(stdout.trim()), 'profile-unverified');
    return stdout.trim();
  },
};
