import { createHash } from 'node:crypto';
import { constants as fsConstants, promises as fsp } from 'node:fs';
import path from 'node:path';
import { text } from 'node:stream/consumers';

import packageMetadata from '../package.json' with { type: 'json' };
import {
  assertFreshConsumerProductionAudit,
  isCanonicalSha512Integrity,
} from './publish-preview-release.js';

const MAX_PACK_REPORT_BYTES = 16 * 1024 * 1024;
const MAX_PACKAGE_ARCHIVE_BYTES = 128 * 1024 * 1024;

/**
 * Validate the descriptor we actually read, and stop if the file grows.
 * @param {string} file - Absolute path to the report or tarball.
 * @param {string} label - File description for diagnostics.
 * @param {number} limit - Maximum bytes allowed.
 * @param {number} [expected] - Exact byte count from npm pack.
 * @yields {Buffer} - One file chunk.
 * @returns {AsyncIterable<Buffer>} - Bounded file contents.
 */
async function* readRegular(file, label, limit, expected) {
  const invalid = new Error(
    `Expected a regular ${label} of the declared size.`,
  );
  if (!(await fsp.lstat(file)).isFile()) throw invalid;
  const handle = await fsp.open(
    file,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      !stat.size ||
      stat.size > limit ||
      (expected !== undefined && stat.size !== expected)
    ) {
      throw invalid;
    }
    let remaining = stat.size;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      remaining -= chunk.length;
      if (remaining < 0) throw invalid;
      yield chunk;
    }
    if (remaining) throw invalid;
  } finally {
    await handle.close();
  }
}

/**
 * Check the no-root-install candidate before handing it to any downstream job.
 * @param {string[]} argv - Path to npm pack's JSON output beside the core tarball.
 * @param {import('./publish-preview-release.js').CommandRunner} [command] - Process boundary.
 * @returns {Promise<string>} SHA-512 integrity of the audited tarball.
 */
export async function auditPreviewCandidate(argv, command) {
  if (
    !Array.isArray(argv) ||
    argv.length !== 2 ||
    argv[0] !== '--pack-report' ||
    typeof argv[1] !== 'string' ||
    argv[1].length === 0 ||
    argv[1].includes('\0')
  ) {
    throw new TypeError(
      'Usage: audit-preview-candidate.js --pack-report <path>',
    );
  }
  if (
    packageMetadata.name !== '@wharfie/wharfie' ||
    typeof packageMetadata.version !== 'string' ||
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(packageMetadata.version)
  ) {
    throw new TypeError(
      'Expected exact @wharfie/wharfie release version in package.json.',
    );
  }
  const reportPath = path.resolve(argv[1]);
  const report = await text(
    readRegular(reportPath, 'npm pack JSON report', MAX_PACK_REPORT_BYTES),
  );
  let results;
  try {
    results = JSON.parse(report);
  } catch (cause) {
    throw new TypeError('Invalid npm pack JSON report.', { cause });
  }
  const filename = `wharfie-wharfie-${packageMetadata.version}.tgz`;
  const entry = Array.isArray(results) && results.length === 1 && results[0];
  if (
    !entry ||
    entry.name !== '@wharfie/wharfie' ||
    entry.version !== packageMetadata.version ||
    entry.filename !== filename ||
    !Number.isSafeInteger(entry.size) ||
    entry.size <= 0 ||
    entry.size > MAX_PACKAGE_ARCHIVE_BYTES ||
    !isCanonicalSha512Integrity(entry.integrity) ||
    (Object.hasOwn(entry, 'shasum') &&
      (typeof entry.shasum !== 'string' ||
        !/^[a-f0-9]{40}$/u.test(entry.shasum)))
  ) {
    throw new TypeError(
      'Expected one npm pack result with valid metadata for the exact core candidate.',
    );
  }

  const { size, integrity, shasum } = entry;
  const tarball = path.join(path.dirname(reportPath), filename);
  const verifyBytes = async () => {
    const sha512 = createHash('sha512');
    const sha1 = shasum ? createHash('sha1') : null;
    for await (const chunk of readRegular(
      tarball,
      'core tarball',
      MAX_PACKAGE_ARCHIVE_BYTES,
      size,
    )) {
      sha512.update(chunk);
      sha1?.update(chunk);
    }
    if (`sha512-${sha512.digest('base64')}` !== integrity) {
      throw new Error('Core candidate does not match npm pack integrity.');
    }
    if (sha1 && sha1.digest('hex') !== shasum) {
      throw new Error('Core candidate does not match npm pack shasum.');
    }
  };
  await verifyBytes();
  await assertFreshConsumerProductionAudit(tarball, integrity, command);
  await verifyBytes();
  return integrity;
}

// Comparing argv paths would skip this gate with exit 0 in a symlinked checkout.
if (import.meta.main) {
  const integrity = await auditPreviewCandidate(process.argv.slice(2));
  process.stdout.write(
    `Fresh core-only consumer passed npm audit at the moderate threshold: ${packageMetadata.name}@${packageMetadata.version} ${integrity}\n`,
  );
}
