import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  LIVE_DEPLOYMENT_GUEST_MAINTENANCE_FILES,
  LIVE_DEPLOYMENT_GUEST_MAINTENANCE_PROBE,
  decodeLiveDeploymentGuestMaintenance,
} from '../../scripts/live-deployment-guest-maintenance.js';

const STARTED_AT = Date.parse('2026-11-19T23:07:43Z');
const BEFORE = STARTED_AT / 1000 - 60;
const AFTER = STARTED_AT / 1000 + 60;
const OLD_RUN =
  'Start-Date: 2026-11-01  06:10:00\nEnd-Date: 2026-11-01  06:10:09\n';
const RUN = `
Start-Date: 2026-11-20  06:20:01
Commandline: /usr/bin/unattended-upgrade
Upgrade: libc6:amd64 (2.39-0ubuntu8.3, 2.39-0ubuntu8.4), locales:amd64 (2.39-0ubuntu8.3, 2.39-0ubuntu8.4)
End-Date: 2026-11-20  06:20:41
`;

/**
 * Render one probe line exactly as the guest shell does.
 * @param {string} name - Fixed file name.
 * @param {string} text - Retained tail.
 * @param {{size?: number, rotated?: number|string}} [options] - File metadata.
 * @returns {string} - Probe line.
 */
function read(name, text, { size, rotated = '-' } = {}) {
  const bytes = Buffer.from(text, 'latin1');
  return `${name} read ${size ?? bytes.length} ${AFTER} ${rotated} ${bytes.toString('base64') || '-'}`;
}

/**
 * @param {Record<string, string>} [lines] - Replacement probe lines.
 * @param {string} [offset] - Guest UTC offset.
 * @returns {ReturnType<typeof decodeLiveDeploymentGuestMaintenance>} - Evidence.
 */
function decode(lines = {}, offset = '+0000') {
  const output = [
    `offset ${offset}`,
    ...Object.keys(LIVE_DEPLOYMENT_GUEST_MAINTENANCE_FILES).map(
      (name) => lines[name] ?? `${name} absent - - - -`,
    ),
    '',
  ].join('\n');
  return decodeLiveDeploymentGuestMaintenance(Buffer.from(output), STARTED_AT);
}

describe('guest maintenance evidence', () => {
  test('retains the upgrade window, dpkg actions and reboot indicators', () => {
    const { files, utcOffset } = decode({
      aptHistory: read('aptHistory', OLD_RUN + RUN),
      dpkgLog: read(
        'dpkgLog',
        '2026-11-01 06:10:01 startup archives unpack\n2026-11-20 06:20:09 upgrade libc6:amd64 2.39-0ubuntu8.3 2.39-0ubuntu8.4\n2026-11-20 06:20:10 install new:all <none> 1.0\n',
      ),
      rebootRequired: read(
        'rebootRequired',
        '*** System restart required ***\n',
      ),
      rebootRequiredPackages: read(
        'rebootRequiredPackages',
        'linux-image-6.8.0-90-generic\nlinux-base\n',
      ),
    });
    expect(utcOffset).toBe('+00:00');
    expect(files.aptHistory).toMatchObject({
      status: 'read',
      truncated: false,
      coversWindow: true,
      omittedLines: 0,
    });
    expect(files.aptHistory.text).toContain('libc6:amd64');
    expect(files.dpkgLog).toMatchObject({
      coversWindow: true,
      omittedLines: 0,
    });
    expect(files.rebootRequired.text).toBe('*** System restart required ***\n');
    expect(files.rebootRequiredPackages.text).toContain('linux-base\n');
  });

  test('omits logins, manual command lines and unrecognized text', () => {
    const { files } = decode({
      aptHistory: read(
        'aptHistory',
        `${OLD_RUN}Commandline: apt-get -o Acquire::http::Proxy=http://user:SECRET@proxy install x\nRequested-By: SECRET (1000)\nError: SECRET\n`,
      ),
      dpkgLog: read(
        'dpkgLog',
        '2026-11-20 06:20:09 conffile /etc/SECRET keep\nSECRET\n',
      ),
      rebootRequired: read('rebootRequired', 'SECRET\n'),
      rebootRequiredPackages: read('rebootRequiredPackages', 'SECRET=1\n'),
    });
    expect(JSON.stringify(files)).not.toContain('SECRET');
    expect(files.aptHistory).toMatchObject({ omittedLines: 3 });
    expect(files.dpkgLog).toMatchObject({ omittedLines: 2, text: '' });
  });

  test('marks oversize logs and drops their partial first line', () => {
    const { maximumBytes } = LIVE_DEPLOYMENT_GUEST_MAINTENANCE_FILES.dpkgLog;
    const line = '2026-11-20 06:20:09 status installed x:amd64 1.0\n';
    const tail = line.repeat(3000).slice(-maximumBytes);
    const { files } = decode({
      dpkgLog: read('dpkgLog', tail, { size: 500_000, rotated: BEFORE }),
    });
    expect(files.dpkgLog).toMatchObject({
      bytes: 500_000,
      truncated: true,
      // The retained tail starts after the soak did.
      coversWindow: false,
      omittedLines: 0,
    });
    expect(files.dpkgLog.text.startsWith('2026-')).toBe(true);
  });

  test('claims window coverage only with evidence reaching back to its start', () => {
    /** @param {string} line @returns {boolean} - Coverage. */
    const covers = (line) =>
      decode({ aptHistory: line }).files.aptHistory.coversWindow;
    // Only entries inside the window: an earlier one may be missing.
    expect(covers(read('aptHistory', RUN))).toBe(false);
    expect(covers(read('aptHistory', RUN, { rotated: BEFORE }))).toBe(true);
    expect(covers(read('aptHistory', '', { rotated: BEFORE }))).toBe(true);
    // Rotated during the window: the earlier part is in the rotated file.
    expect(covers(read('aptHistory', RUN, { rotated: AFTER }))).toBe(false);
    // An old rotation cannot establish what happened to a missing current log.
    expect(covers(`aptHistory absent - - ${BEFORE} -`)).toBe(false);
    expect(covers(`aptHistory absent - - ${AFTER} -`)).toBe(false);
    expect(covers('aptHistory absent - - - -')).toBe(false);
    for (const status of ['symlink', 'not-regular', 'unreadable', 'changed'])
      expect(covers(`aptHistory ${status} - - ${BEFORE} -`)).toBe(false);
  });

  test('reads log times in the guest offset', () => {
    const line = read('aptHistory', 'Start-Date: 2026-11-19  23:30:00\n');
    expect(decode({ aptHistory: line }).files.aptHistory.coversWindow).toBe(
      false,
    );
    expect(
      decode({ aptHistory: line }, '+0100').files.aptHistory.coversWindow,
    ).toBe(true);
  });

  test('refuses malformed, short or unbounded probe output', () => {
    for (const line of [
      'aptHistory surprise - - - -',
      'aptHistory absent 1 - - -',
      'dpkgLog absent - - - -',
      `aptHistory read 100 ${AFTER} - eA==`,
      `aptHistory read 0 ${AFTER} - eA==`,
      `aptHistory read 1 ${AFTER} - !!!!`,
      read('aptHistory', 'x'.repeat(48 * 1024 + 1)),
    ])
      expect(() => decode({ aptHistory: line })).toThrow();
    expect(() =>
      decodeLiveDeploymentGuestMaintenance(Buffer.from('private\n'), 1),
    ).toThrow();
  });

  test('keeps the worst-case receipt inside the 256 KiB export limit', () => {
    /** @param {keyof typeof LIVE_DEPLOYMENT_GUEST_MAINTENANCE_FILES} name @param {string} line @returns {string} - Full tail. */
    const full = (name, line) => {
      const { maximumBytes } = LIVE_DEPLOYMENT_GUEST_MAINTENANCE_FILES[name];
      return read(name, line.repeat(maximumBytes).slice(-maximumBytes), {
        size: maximumBytes * 2,
      });
    };
    const lines = {
      aptHistory: full('aptHistory', 'Install: a\n'),
      dpkgLog: full('dpkgLog', '2026-11-20 06:20:09 startup a\n'),
      rebootRequired: full(
        'rebootRequired',
        '*** System restart required ***\n',
      ),
      rebootRequiredPackages: full('rebootRequiredPackages', 'a\n'),
    };
    expect(Object.values(lines).join('\n').length).toBeLessThan(250 * 1024);
    expect(
      Buffer.byteLength(JSON.stringify(decode(lines), null, 2)),
    ).toBeLessThan(250 * 1024);
  });
});

// The guest is Ubuntu; its GNU tools and /proc are absent on macOS.
const onLinux = process.platform === 'linux' ? describe : describe.skip;
onLinux('guest maintenance probe', () => {
  /** @type {string} */
  let root;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'guest-probe-')));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  /**
   * @param {string[]} names - Files under the fixture root.
   * @param {string} [source] - Probe source.
   * @returns {string[]} - Probe lines after the UTC offset.
   */
  const probe = (names, source = LIVE_DEPLOYMENT_GUEST_MAINTENANCE_PROBE) => {
    const result = spawnSync(
      '/bin/sh',
      [
        '-c',
        source,
        'probe',
        ...names.flatMap((name) => [name, path.join(root, name), '8']),
      ],
      { encoding: 'utf8', timeout: 10_000 },
    );
    expect(result.status).toBe(0);
    const lines = result.stdout.trimEnd().split('\n');
    expect(lines.shift()).toMatch(/^offset [+-][0-9]{4}$/);
    return lines;
  };

  test('bounds regular files and never follows links or opens special files', () => {
    writeFileSync(path.join(root, 'dpkgLog'), 'first\nsecond\n');
    writeFileSync(path.join(root, 'dpkgLog.1'), 'rotated');
    utimesSync(path.join(root, 'dpkgLog.1'), 1000, 1000);
    symlinkSync('/etc/passwd', path.join(root, 'dpkgLog.1.gz'));
    writeFileSync(path.join(root, 'empty'), '');
    symlinkSync('dpkgLog', path.join(root, 'link'));
    symlinkSync('missing', path.join(root, 'dangling'));
    mkdirSync(path.join(root, 'real'));
    writeFileSync(path.join(root, 'real/log'), 'x');
    symlinkSync('real', path.join(root, 'parent'));
    expect(spawnSync('mkfifo', [path.join(root, 'fifo')]).status).toBe(0);
    const lines = probe([
      'dpkgLog',
      'empty',
      'link',
      'dangling',
      'parent/log',
      'fifo',
      'gone',
      'gone/log',
    ]);
    expect(lines[0]).toMatch(
      new RegExp(
        `^dpkgLog read 13 [0-9]+ 1000 ${Buffer.from('\nsecond\n').toString('base64')}$`,
      ),
    );
    expect(lines[1]).toMatch(/^empty read 0 [0-9]+ - -$/);
    expect(lines.slice(2)).toEqual([
      'link symlink - - - -',
      'dangling symlink - - - -',
      'parent/log symlink - - - -',
      'fifo not-regular - - - -',
      'gone absent - - - -',
      'gone/log absent - - - -',
    ]);
  });

  test('refuses a file replaced by a link after the first checks', () => {
    writeFileSync(path.join(root, 'log'), 'content');
    const raced = LIVE_DEPLOYMENT_GUEST_MAINTENANCE_PROBE.replace(
      'exec 3<"$1"',
      '/bin/rm -f "$1"; /bin/ln -s /etc/passwd "$1"; exec 3<"$1"',
    );
    expect(raced).not.toBe(LIVE_DEPLOYMENT_GUEST_MAINTENANCE_PROBE);
    expect(probe(['log'], raced)).toEqual(['log changed - - - -']);
  });

  test('does not label a tail as complete after a concurrent append', () => {
    writeFileSync(path.join(root, 'log'), 'short');
    const raced = LIVE_DEPLOYMENT_GUEST_MAINTENANCE_PROBE.replace(
      'data=$(',
      'printf "more data" >> "$1"; data=$(',
    );
    expect(probe(['log'], raced)).toEqual(['log changed - - - -']);
  });

  test('reports an unreadable file without its content', () => {
    if (process.getuid?.() === 0) return;
    writeFileSync(path.join(root, 'log'), 'content');
    chmodSync(path.join(root, 'log'), 0);
    expect(probe(['log'])).toEqual(['log unreadable - - - -']);
  });
});
