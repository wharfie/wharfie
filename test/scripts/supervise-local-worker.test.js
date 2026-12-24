/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const parent = fileURLToPath(
  new URL('../../scripts/supervise-local-worker.sh', import.meta.url),
);
const enroll = '--enroll-supervisor';
const resume = '--supervised';

it.each([
  { outcome: 'refused', status: 78, modes: [enroll] },
  { outcome: 'error', status: 1, modes: [enroll] },
  { outcome: 'drain', status: 0, modes: [enroll] },
  { outcome: 'killed', status: 0, modes: [enroll, resume] },
  { outcome: 'refused-after-kill', status: 78, modes: [enroll, resume] },
  { outcome: 'killed-twice', status: 78, modes: [enroll, resume] },
])('bounds relaunch and preserves supervisor status: $outcome', (test) => {
  const root = mkdtempSync(join(tmpdir(), 'supervisor-'));
  const app = join(root, 'mock app');
  const calls = join(root, 'worker invocations');
  try {
    writeFileSync(
      app,
      `#!/bin/sh
      [ "$1 $2" = "wharfie worker" ] || exit 88
      echo "$PPID $3" >> "$4"
      case "$SCENARIO" in
        refused) exit 78 ;;
        error) exit 1 ;;
        drain)
          trap 'exit 0' TERM
          kill -TERM "$PPID"
          /bin/sleep 1
          exit 89 ;;
      esac
      if [ "$3" = "--enroll-supervisor" ]; then kill -KILL "$$"; fi
      case "$SCENARIO" in
        refused-after-kill) exit 78 ;;
        killed-twice) kill -KILL "$$" ;;
        *) exit 0 ;;
      esac
      `,
      { mode: 0o700 },
    );
    const result = spawnSync('/bin/sh', [parent, app, enroll, calls], {
      cwd: root,
      env: { PATH: '', SCENARIO: test.outcome },
      killSignal: 'SIGKILL',
      timeout: 4000,
    });
    expect(result.status).toBe(test.status);
    expect(readFileSync(calls, 'utf8').trim().split('\n')).toEqual(
      test.modes.map((mode) => `${result.pid} ${mode}`),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
