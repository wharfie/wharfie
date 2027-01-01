import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  AWS_RETAINED_STORAGE_HOST_PREFLIGHT_SEA_SOURCE_MAX_ARCHIVE_BYTES as tar,
  AWS_RETAINED_STORAGE_HOST_PREFLIGHT_SEA_SOURCE_MAX_ENTRIES as entries,
  AWS_RETAINED_STORAGE_HOST_PREFLIGHT_SEA_SOURCE_MAX_EXPANDED_BYTES as expanded,
  AWS_RETAINED_STORAGE_HOST_PREFLIGHT_SEA_SOURCE_MAX_FILE_BYTES as file,
  createAwsRetainedStorageHostPreflightSeaSourceSnapshot,
} from '../aws-host-retained-storage-host-preflight-sea-source.js';

// Use the actual offline snapshot boundary, including its comparison to
// ls-tree, tar modes, parent directories, size limits and extracted bytes.
const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
  encoding: 'utf8',
}).trim();
if (sourceCommit !== process.env.CANDIDATE_SHA)
  throw new Error('Expected the exact candidate checkout.');

const snapshot = await createAwsRetainedStorageHostPreflightSeaSourceSnapshot({
  sourceCommit,
});
try {
  const paths = readdirSync(snapshot.root, {
    encoding: 'utf8',
    recursive: true,
  });
  const suite = 'conformance/v1/';
  const registry = path.join(snapshot.root, suite, 'profiles.json');
  const { suiteFiles } = JSON.parse(readFileSync(registry, 'utf8'));
  const selected = new Set(suiteFiles);
  const digest = createHash('sha256');
  let bytes = 0;
  let largest = 0;
  let files = 0;
  let members = 0;
  for (const name of paths.sort((a, b) =>
    Buffer.compare(Buffer.from(a), Buffer.from(b)),
  )) {
    const absolute = path.join(snapshot.root, name);
    const stat = statSync(absolute);
    if (stat.isDirectory()) continue;
    bytes += stat.size;
    largest = Math.max(largest, stat.size);
    files++;
    if (name.startsWith(suite)) {
      const relative = name.slice(suite.length);
      if (!selected.delete(relative) && !relative.startsWith('vectors/'))
        continue;
      members++;
      digest.update(`${relative}\0${stat.size}\0`);
      digest.update(readFileSync(absolute));
    }
  }
  if (!members || selected.size) throw new Error('Missing portable suite.');
  /** @type {[string, number, number][]} */
  const rows = [
    ['Expanded bytes', bytes, expanded],
    ['Git tar bytes', snapshot.archive.size, tar],
    ['Largest file bytes', largest, file],
    ['Regular files', files, entries],
    ['Tar entries including directories', paths.length, entries],
  ];
  const summary = [
    `Candidate: ${sourceCommit}`,
    `Case bundle SHA-256 (${members} files): ${digest.digest('hex')}`,
    '',
    'AWS whole-tree source snapshot | Used | Limit | Remaining',
    '--- | ---: | ---: | ---:',
    ...rows.map(
      ([label, used, max]) => `${label} | ${used} | ${max} | ${max - used}`,
    ),
    '',
  ].join('\n');
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
} finally {
  await snapshot.close();
}
