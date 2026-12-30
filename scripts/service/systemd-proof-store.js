import assert from 'node:assert/strict';

import { openInstalledStore } from '../installed-store-open.js';
import { isSeaProcessPausedByInspector } from '../sea-inspector.js';

/**
 * Resolve the control store afresh at each breakpoint. An activation can
 * write through a running resident, or hold the store itself between units.
 * The endpoint only tells us whose handshake to avoid; the holder lock
 * independently identifies the writer for each native read.
 * @template T
 * @param {Record<string, any>} modules - Installed adapter, host and DB config.
 * @param {string} controlPath - Installed control store.
 * @param {{child: {pid?: number}, getExit: () => unknown} | undefined} command - Child at a verified breakpoint, if any.
 * @param {(db: Record<string, any>, isPausedHere: (pid: number) => boolean) => Promise<T>} read - One observation before the next resume.
 * @returns {Promise<T>} - Snapshot after closing the reader.
 */
export async function withSystemdProofControl(
  modules,
  controlPath,
  command,
  read,
) {
  const pausedPid = command?.child.pid;
  const isPausedHere = (/** @type {number} */ pid) =>
    pid === pausedPid &&
    command?.getExit() === null &&
    isSeaProcessPausedByInspector(pid);
  let db;
  if (command) {
    assert.ok(
      pausedPid && pausedPid > 0 && isPausedHere(pausedPid),
      'expected an inspector-paused proof process',
    );
    const endpoint = await modules.host.findLocalStoreHost({
      storePath: controlPath,
    });
    const hostPid = Number(/-(\d+)-[0-9a-f]+\.sock$/.exec(endpoint ?? '')?.[1]);
    if (!endpoint || hostPid === pausedPid) {
      db = await openInstalledStore(modules.adapter, controlPath, true, {
        isPausedHere,
      });
    }
  }
  db ??= await modules.dbConfig.createControlDBClient('lmdb', {
    path: controlPath,
    readOnly: true,
  });
  try {
    return await read(db, isPausedHere);
  } finally {
    await db.close();
  }
}
