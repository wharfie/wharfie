import { createHash } from 'node:crypto';
import {
  constants as fsConstants,
  promises as fsp,
  realpathSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import packageMetadata from '../package.json' with { type: 'json' };
import {
  assertFreshConsumerProductionAudit,
  isCanonicalSha512Integrity,
} from './publish-preview-release.js';

const MAX_PACK_REPORT_BYTES = 16 * 1024 * 1024;
const MAX_PACKAGE_ARCHIVE_BYTES = 128 * 1024 * 1024;

/**
 * @returns {boolean} Whether this module was invoked directly as the CLI entry point.
 */
function isDirectExecution() {
  if (typeof process.argv[1] !== 'string' || process.argv[1].length === 0) {
    return false;
  }
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

/**
 * Read a bounded regular non-symlink npm pack report file.
 * @param {string} reportPath - Absolute path to the npm pack JSON output.
 * @returns {Promise<unknown>} Parsed JSON payload.
 */
async function readPackReport(reportPath) {
  const linkStat = await fsp.lstat(reportPath);
  if (
    !linkStat.isFile() ||
    linkStat.size === 0 ||
    linkStat.size > MAX_PACK_REPORT_BYTES
  ) {
    throw new Error('Expected a bounded regular npm pack JSON report file.');
  }
  let handle;
  let text;
  try {
    handle = await fsp.open(
      reportPath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0),
    );
    const fdStat = await handle.stat();
    if (
      !fdStat.isFile() ||
      fdStat.size === 0 ||
      fdStat.size > MAX_PACK_REPORT_BYTES
    ) {
      throw new Error('Expected a bounded regular npm pack JSON report file.');
    }
    text = await handle.readFile({ encoding: 'utf8' });
  } finally {
    await handle?.close();
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new TypeError('npm pack report did not contain valid JSON.', {
      cause: error,
    });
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
  const results = await readPackReport(reportPath);
  const filename = `wharfie-wharfie-${packageMetadata.version}.tgz`;
  const entry =
    Array.isArray(results) &&
    results.length === 1 &&
    results[0] &&
    typeof results[0] === 'object' &&
    !Array.isArray(results[0])
      ? /** @type {Record<string, any>} */ (results[0])
      : null;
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

  const { size, integrity } = entry;
  const expectedShasum = Object.hasOwn(entry, 'shasum')
    ? /** @type {string} */ (entry.shasum)
    : undefined;
  const tarball = path.join(path.dirname(reportPath), filename);
  const verifyBytes = async () => {
    const linkStat = await fsp.lstat(tarball);
    if (!linkStat.isFile() || linkStat.size !== size) {
      throw new Error('Expected a regular core tarball of the packed size.');
    }
    let handle;
    try {
      handle = await fsp.open(
        tarball,
        fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0),
      );
      const fdStat = await handle.stat();
      if (!fdStat.isFile() || fdStat.size !== size) {
        throw new Error('Expected a regular core tarball of the packed size.');
      }
      const sha512 = createHash('sha512');
      const sha1 = expectedShasum ? createHash('sha1') : null;
      let bytesRead = 0;
      for await (const chunk of handle.createReadStream({ autoClose: false })) {
        bytesRead += chunk.length;
        if (bytesRead > size) {
          throw new Error(
            'Expected a regular core tarball of the packed size.',
          );
        }
        sha512.update(chunk);
        sha1?.update(chunk);
      }
      if (bytesRead !== size) {
        throw new Error('Expected a regular core tarball of the packed size.');
      }
      if (`sha512-${sha512.digest('base64')}` !== integrity) {
        throw new Error('Core candidate does not match npm pack integrity.');
      }
      if (sha1 && sha1.digest('hex') !== expectedShasum) {
        throw new Error('Core candidate does not match npm pack shasum.');
      }
    } finally {
      await handle?.close();
    }
  };
  await verifyBytes();
  await assertFreshConsumerProductionAudit(tarball, integrity, command);
  await verifyBytes();
  return integrity;
}

if (isDirectExecution()) {
  const integrity = await auditPreviewCandidate(process.argv.slice(2));
  process.stdout.write(
    `Fresh core-only consumer passed npm audit at the moderate threshold: ${packageMetadata.name}@${packageMetadata.version} ${integrity}\n`,
  );
}
