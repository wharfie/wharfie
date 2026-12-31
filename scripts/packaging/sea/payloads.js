import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

/**
 * Enumerate the exact immutable payload files below one local store.
 * @param {string} root - Payload-store root.
 * @returns {string[]} - Sorted storage keys relative to the root.
 */
function readPhysicalPayloadKeys(root) {
  if (!existsSync(root)) return [];
  /** @type {string[]} */
  const files = [];
  const visit = (/** @type {string} */ directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const filePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(filePath);
      } else if (entry.isFile()) {
        files.push(path.relative(root, filePath).split(path.sep).join('/'));
      } else {
        throw new Error(
          `Execution payload store contains a non-file entry: ${filePath}`,
        );
      }
    }
  };
  visit(root);
  return files.sort();
}

/**
 * Collect local content-addressed storage keys reachable from a rebuilt run.
 * @param {unknown} value - Candidate ledger projection node.
 * @param {Set<string>} [found] - Recursive accumulator.
 * @returns {Set<string>} - Reachable storage keys.
 */
function collectReachablePayloadKeys(value, found = new Set()) {
  if (!value || typeof value !== 'object') return found;
  if (Array.isArray(value)) {
    for (const item of value) collectReachablePayloadKeys(item, found);
    return found;
  }
  const record = /** @type {Record<string, any>} */ (value);
  if (
    record.storage?.kind === 'wharfie.local-content-addressed.v1' &&
    typeof record.storage.key === 'string'
  ) {
    found.add(record.storage.key);
  }
  for (const item of Object.values(record)) {
    collectReachablePayloadKeys(item, found);
  }
  return found;
}

/**
 * Compare physical immutable files with the references retained by one run.
 * @param {string} payloadPath - Local payload-store root.
 * @param {Record<string, any>} run - Verified rebuilt run.
 * @returns {{physical: string[], reachable: string[], orphans: string[]}} - Exact reachability snapshot.
 */
export function readPayloadReachability(payloadPath, run) {
  const physical = readPhysicalPayloadKeys(payloadPath);
  const reachable = [...collectReachablePayloadKeys(run)].sort();
  const reachableSet = new Set(reachable);
  const orphans = physical.filter((key) => !reachableSet.has(key));
  for (const key of reachable) {
    assert.ok(
      physical.includes(key),
      `Execution ledger references a missing payload file: ${key}`,
    );
  }
  return { physical, reachable, orphans };
}

/**
 * Snapshot immutable payload reachability and the exact bytes behind every key.
 * @param {string} payloadPath - Local payload-store root.
 * @param {Record<string, any>} run - Verified rebuilt run.
 * @returns {{physical: string[], reachable: string[], orphans: string[], files: {key: string, size: number, sha256: string}[]}} - Exact storage snapshot.
 */
export function readPayloadStorageSnapshot(payloadPath, run) {
  const reachability = readPayloadReachability(payloadPath, run);
  return {
    ...reachability,
    files: reachability.physical.map((key) => {
      const bytes = readFileSync(path.join(payloadPath, ...key.split('/')));
      return {
        key,
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      };
    }),
  };
}

/**
 * Snapshot one shared payload store against every run that may retain a
 * reference. Successor authorization spans two aggregates, so inspecting only
 * the source or target would misclassify the other aggregate's live payloads as
 * orphans.
 * @param {string} payloadPath - Local payload-store root.
 * @param {Record<string, any>[]} runs - Complete verified aggregate set.
 * @returns {{physical: string[], reachable: string[], orphans: string[], files: {key: string, size: number, sha256: string}[]}} - Exact shared storage snapshot.
 */
export function readPayloadStorageSnapshotForRuns(payloadPath, runs) {
  const physical = readPhysicalPayloadKeys(payloadPath);
  const reachableSet = new Set();
  for (const run of runs) collectReachablePayloadKeys(run, reachableSet);
  const reachable = [...reachableSet].sort();
  const orphans = physical.filter((key) => !reachableSet.has(key));
  for (const key of reachable) {
    assert.ok(
      physical.includes(key),
      `Execution ledger references a missing payload file: ${key}`,
    );
  }
  return {
    physical,
    reachable,
    orphans,
    files: physical.map((key) => {
      const bytes = readFileSync(path.join(payloadPath, ...key.split('/')));
      return {
        key,
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      };
    }),
  };
}

/**
 * Read one immutable payload and bind its reference to the physical local
 * content-addressed file rather than trusting a projection alone.
 * @param {{payloadStoreId: string, readExecutionPayload: (reference: Record<string, any>) => Promise<any>}} fixture - Installed payload reader.
 * @param {Record<string, any>} reference - Retained immutable reference.
 * @param {{files: {key: string, size: number, sha256: string}[]}} payloadStorage - Physical payload snapshot.
 * @param {string} payloadSchema - Exact semantic payload schema.
 * @param {string} label - Assertion context.
 * @returns {Promise<any>} - Exact referenced JSON payload.
 */
export async function readSeaPhysicalPayload(
  fixture,
  reference,
  payloadStorage,
  payloadSchema,
  label,
) {
  const file = payloadStorage.files.find(
    (candidate) => candidate.key === reference.storage.key,
  );
  assert.ok(file, `${label} payload is not physical`);
  assert.equal(reference.schemaVersion, 1);
  assert.equal(reference.kind, 'executionPayloadReference');
  assert.equal(reference.mediaType, 'application/json');
  assert.equal(reference.payloadSchema, payloadSchema);
  assert.deepEqual(reference.storage, {
    kind: 'wharfie.local-content-addressed.v1',
    storeId: fixture.payloadStoreId,
    key: file.key,
  });
  assert.equal(reference.size, file.size);
  assert.deepEqual(reference.digest, {
    algorithm: 'sha256',
    value: Buffer.from(file.sha256, 'hex').toString('base64url'),
  });
  return JSON.parse(
    JSON.stringify(await fixture.readExecutionPayload(reference)),
  );
}
