/* eslint-disable jsdoc/require-param, jsdoc/require-param-description, jsdoc/require-returns, jsdoc/require-returns-description -- Fixed acceptance probe and its strict decoder. */

import assert from 'node:assert/strict';

/**
 * The only guest files read. `/run` is the real directory behind `/var/run`,
 * so every path here must resolve to itself. All are world-readable on stock
 * Ubuntu 24.04; term.log and the system journal are not, and are never read.
 */
export const LIVE_DEPLOYMENT_GUEST_MAINTENANCE_FILES = Object.freeze({
  aptHistory: Object.freeze({
    path: '/var/log/apt/history.log',
    maximumBytes: 48 * 1024,
  }),
  dpkgLog: Object.freeze({
    path: '/var/log/dpkg.log',
    maximumBytes: 88 * 1024,
  }),
  rebootRequired: Object.freeze({
    path: '/run/reboot-required',
    maximumBytes: 1024,
  }),
  rebootRequiredPackages: Object.freeze({
    path: '/run/reboot-required.pkgs',
    maximumBytes: 4096,
  }),
});

// One line per fixed file: name, status, size, mtime, newest rotated mtime,
// base64 tail. After opening, the descriptor itself must still name the
// expected path, so a link or rotation that races the first checks is refused.
export const LIVE_DEPLOYMENT_GUEST_MAINTENANCE_PROBE = `set -eu
export LC_ALL=C
rotated() {
  newest=-
  for old in "$1.1" "$1.1.gz"; do
    if test -f "$old" && test ! -L "$old"; then
      at=$(/usr/bin/stat -c %Y -- "$old")
      if test "$newest" = - || test "$at" -gt "$newest"; then newest=$at; fi
    fi
  done
  printf '%s' "$newest"
}
content() {
  exec 3<"$1" || return 1
  test "$(/usr/bin/readlink /proc/self/fd/3)" = "$1" || return 1
  meta=$(/usr/bin/stat -L -c '%s %Y' /proc/self/fd/3) || return 1
  data=$(/usr/bin/tail -c "$2" <&3 | /usr/bin/head -c "$2" | /usr/bin/base64 -w0) || return 1
  test "$(/usr/bin/stat -L -c '%s %Y' /proc/self/fd/3)" = "$meta" || return 1
  test "$(/usr/bin/readlink /proc/self/fd/3)" = "$1" || return 1
  printf '%s %s' "$meta" "\${data:--}"
}
probe() {
  old=-
  case "$1" in
    aptHistory|dpkgLog) old=$(rotated "$2") ;;
  esac
  if test ! -e "$2" && test ! -L "$2"; then status=absent
  elif test "$(/usr/bin/readlink -f -- "$2")" != "$2"; then status=symlink
  elif test ! -f "$2"; then status=not-regular
  elif test ! -r "$2"; then status=unreadable
  elif value=$(content "$2" "$3"); then
    set -- "$1" $value
    printf '%s read %s %s %s %s\\n' "$1" "$2" "$3" "$old" "$4"
    return 0
  else status=changed
  fi
  printf '%s %s - - %s -\\n' "$1" "$status" "$old"
}
printf 'offset %s\\n' "$(/usr/bin/date +%z)"
while test "$#" -gt 0; do
  probe "$1" "$2" "$3"
  shift 3
done
`;

/** Positional arguments for the fixed probe. */
export function liveDeploymentGuestMaintenanceArguments() {
  return Object.entries(LIVE_DEPLOYMENT_GUEST_MAINTENANCE_FILES).flatMap(
    ([name, file]) => [name, file.path, String(file.maximumBytes)],
  );
}

const STAMP = '[0-9]{4}-[0-9]{2}-[0-9]{2} {1,2}[0-9]{2}:[0-9]{2}:[0-9]{2}';
const APT_DATE = new RegExp(`^(?:Start|End)-Date: (${STAMP})$`);
const APT_PACKAGES =
  /^(?:Install|Reinstall|Upgrade|Downgrade|Remove|Purge): [A-Za-z0-9.+:~_(), -]+$/;
const DPKG = new RegExp(
  `^(${STAMP}) (?:startup|status|install|upgrade|configure|trigproc|remove|purge|disappear) [A-Za-z0-9.+:~_<> -]+$`,
);
const PACKAGE = /^[a-z0-9][a-z0-9.+-]*$/;

/**
 * Keep recognized package-manager lines only. A manual apt command line can
 * carry a proxy password, and Requested-By names a login; neither is retained.
 * @type {Record<string, (line: string) => string|null>}
 */
const KEEP = {
  aptHistory: (line) => {
    if (APT_DATE.test(line) || APT_PACKAGES.test(line)) return line;
    if (line === 'Commandline: /usr/bin/unattended-upgrade') return line;
    return null;
  },
  dpkgLog: (line) => (DPKG.test(line) ? line : null),
  rebootRequired: (line) =>
    line === '*** System restart required ***' ? line : null,
  rebootRequiredPackages: (line) => (PACKAGE.test(line) ? line : null),
};

/** @param {string} line @param {string} offset */
function lineTime(line, offset) {
  const stamp = (APT_DATE.exec(line) ?? DPKG.exec(line))?.[1];
  if (stamp === undefined) return null;
  const time = Date.parse(`${stamp.replace(/ +/, 'T')}${offset}`);
  return Number.isNaN(time) ? null : time;
}

/** @param {string} value */
function count(value) {
  assert.match(value, /^[0-9]{1,15}$/);
  return Number(value);
}

/**
 * Decode one bounded probe. `coversWindow` is true only when the retained log
 * reaches back to the window start; otherwise silence is not evidence.
 * @param {Buffer} bytes
 * @param {number} startedAt
 */
export function decodeLiveDeploymentGuestMaintenance(bytes, startedAt) {
  assert.ok(Number.isSafeInteger(startedAt) && startedAt > 0);
  const lines = bytes.toString('latin1').split('\n');
  const entries = Object.entries(LIVE_DEPLOYMENT_GUEST_MAINTENANCE_FILES);
  assert.equal(lines.length, entries.length + 2);
  assert.equal(lines.at(-1), '');
  const offset = /^offset ([+-][0-9]{2})([0-9]{2})$/.exec(lines[0]);
  assert.ok(offset);
  const utcOffset = `${offset[1]}:${offset[2]}`;
  const files = /** @type {Record<string, any>} */ ({});
  for (const [index, [name, file]] of entries.entries()) {
    const fields = lines[index + 1].split(' ');
    assert.equal(fields.length, 6);
    const [label, status, size, modified, rotated, data] = fields;
    assert.equal(label, name);
    const rotatedModifiedAt = rotated === '-' ? null : count(rotated) * 1000;
    const log = name === 'aptHistory' || name === 'dpkgLog';
    // Rotation keeps the old file's mtime: its last write. A later write than
    // the window start means part of the window is only in the rotated file.
    // stat reports whole seconds. A write in the starting second may overlap.
    const rotatedInWindow =
      rotatedModifiedAt !== null && rotatedModifiedAt + 999 >= startedAt;
    const result = /** @type {Record<string, any>} */ ({
      path: file.path,
      status,
      ...(log ? { rotatedModifiedAt, coversWindow: false } : {}),
    });
    files[name] = result;
    if (status !== 'read') {
      assert.ok(
        ['absent', 'symlink', 'not-regular', 'unreadable', 'changed'].includes(
          status,
        ),
      );
      assert.deepEqual([size, modified, data], ['-', '-', '-']);
      continue;
    }
    const total = count(size);
    const raw = Buffer.from(data === '-' ? '' : data, 'base64');
    assert.equal(raw.toString('base64'), data === '-' ? '' : data);
    assert.ok(raw.length <= file.maximumBytes);
    assert.equal(raw.length, Math.min(total, file.maximumBytes));
    const truncated = total > file.maximumBytes;
    const source = raw.toString('latin1').split('\n');
    if (truncated) source.shift();
    const present = source.filter((line) => line !== '');
    const kept = present.flatMap((line) => KEEP[name](line) ?? []);
    Object.assign(result, {
      bytes: total,
      modifiedAt: count(modified) * 1000,
      truncated,
      omittedLines: present.length - kept.length,
      text: kept.map((line) => `${line}\n`).join(''),
    });
    if (log) {
      const first = kept
        .map((line) => lineTime(line, utcOffset))
        .find((time) => time !== null);
      // Without an earlier entry or an earlier rotated file, a missing prefix
      // cannot be told apart from an idle package manager.
      result.coversWindow =
        !rotatedInWindow &&
        ((first !== undefined && first <= startedAt) ||
          (!truncated && rotatedModifiedAt !== null));
    }
  }
  return { utcOffset, files };
}
