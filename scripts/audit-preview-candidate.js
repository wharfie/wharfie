import { createHash } from 'node:crypto';
import { createReadStream, promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import packageMetadata from '../package.json' with { type: 'json' };
import { assertFreshConsumerProductionAudit } from './publish-preview-release.js';

/**
 * Check the no-root-install candidate before handing it to any downstream job.
 * @param {string[]} argv - Path to npm pack's JSON output beside the core tarball.
 * @param {import('./publish-preview-release.js').CommandRunner} [command] - Process boundary.
 * @returns {Promise<string>} SHA-512 integrity of the audited tarball.
 */
export async function auditPreviewCandidate(argv, command) {
  if (argv.length !== 2 || argv[0] !== '--pack-report' || !argv[1]) {
    throw new TypeError(
      'Usage: audit-preview-candidate.js --pack-report <path>',
    );
  }
  const reportPath = path.resolve(argv[1]);
  const results = JSON.parse(await fsp.readFile(reportPath, 'utf8'));
  const filename = `wharfie-wharfie-${packageMetadata.version}.tgz`;
  if (
    !Array.isArray(results) ||
    results.length !== 1 ||
    results[0]?.name !== '@wharfie/wharfie' ||
    results[0].version !== packageMetadata.version ||
    results[0].filename !== filename
  ) {
    throw new TypeError(
      'Expected one npm pack result for the exact core candidate.',
    );
  }

  const [{ size, integrity }] = results;
  const tarball = path.join(path.dirname(reportPath), filename);
  const verifyBytes = async () => {
    const stat = await fsp.lstat(tarball);
    if (!stat.isFile() || stat.size !== size || !size) {
      throw new Error('Expected a regular core tarball of the packed size.');
    }
    const hash = createHash('sha512');
    for await (const chunk of createReadStream(tarball)) hash.update(chunk);
    if (`sha512-${hash.digest('base64')}` !== integrity) {
      throw new Error('Core candidate does not match npm pack integrity.');
    }
  };
  await verifyBytes();
  await assertFreshConsumerProductionAudit(tarball, integrity, command);
  await verifyBytes();
  return integrity;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const integrity = await auditPreviewCandidate(process.argv.slice(2));
  process.stdout.write(
    `Fresh core-only consumer passed npm audit at the moderate threshold: ${packageMetadata.name}@${packageMetadata.version} ${integrity}\n`,
  );
}
