import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * @typedef {import('../../src/app.js').BatchItemContext} Item
 * @typedef {import('../../src/app.js').BatchProgress} Progress
 */

const directories = /** @type {string[]} */ ([]);

/** @returns {string} - Private directory removed by removeBatchDirectories. */
export function createBatchDirectory() {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'wharfie-batch-'));
  directories.push(directory);
  return directory;
}

/** Remove every directory this file created. */
export function removeBatchDirectories() {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * @param {Record<string, string>} work - Work ID by key.
 * @returns {import('../../src/app.js').ResumableBatchOptions['next']} - Ordered selection.
 */
export function selectFrom(work) {
  return ({ after }) => {
    const key = Object.keys(work)
      .sort()
      .find((candidate) => after === null || candidate > after);
    return key === undefined ? null : { key, workId: work[key] };
  };
}

/**
 * A destination that records every commit, so a repeated effect is visible.
 * @returns {{commits: string[], keys: string[], perform: (item: Item) => void, verify: (item: Item) => 'committed' | 'safe-to-run'}} - Observable destination.
 */
export function createDestination() {
  const commits = /** @type {string[]} */ ([]);
  const keys = /** @type {string[]} */ ([]);
  return {
    commits,
    keys,
    perform(item) {
      commits.push(item.operationId);
      keys.push(item.key);
    },
    verify: (item) =>
      commits.includes(item.operationId) ? 'committed' : 'safe-to-run',
  };
}

/**
 * @param {Progress['reason']} reason - Expected end of the pass.
 * @param {Partial<Progress>} [counts] - Expected nonzero counts.
 * @returns {Progress} - Complete expected result, so extra fields fail.
 */
export function progress(reason, counts = {}) {
  return {
    reason,
    visited: 0,
    attempted: 0,
    completed: 0,
    recovered: 0,
    skipped: 0,
    changed: 0,
    deferred: 0,
    blocked: 0,
    uncertain: 0,
    timedOut: 0,
    ...counts,
  };
}
