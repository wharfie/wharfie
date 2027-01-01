import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Paths require an explanation; they cannot prove what the patch does.
// Only the transport seam inside a frozen tree can claim adapter-only scope.
const frozen =
  /^src\/(?:ledger|application-state|storage|service|execution)\//u;
const transport = /^src\/execution\/activities\//u;
const shared = /^(?:src\/|bin\/|packages\/|package(?:-lock)?\.json$)/u;
const nodeSource = /^(?!(?:test|scripts|docs|conformance)\/).+\.[cm]?[jt]s$/u;

/**
 * Enforce the PR evidence contract, leaving semantic verification to review.
 * @param {string[]} paths - Both sides of renames, relative to the repo.
 * @param {string} body - Untrusted PR text (never executed or logged).
 * @param {Set<string>} base - Files present before the change.
 * @param {(path:string)=>string} testSource - Committed regression test.
 * @returns {string} Review route, or throw for missing or conflicting evidence.
 */
export function nodeRoute(paths, body, base, testSource) {
  const fields = new Map();
  for (const line of body.split(/\r?\n/u)) {
    const match = /^Node-([A-Za-z]+):[ \t]*(.*)$/iu.exec(line.trim());
    if (!match) continue;
    const key = match[1].toLowerCase();
    if (fields.has(key)) throw new Error('Duplicate Node routing field.');
    fields.set(key, match[2].trim());
  }
  if (
    !fields.size &&
    !paths.some((file) => shared.test(file) || nodeSource.test(file))
  )
    return 'outside Node review paths';

  /**
   * @param {string} key - PR field suffix.
   * @returns {string} Required value.
   */
  function requireField(key) {
    const value = fields.get(key.toLowerCase());
    if (!value || /^(?:none|n\/a|tbd|todo|-+|<.*>)$/iu.test(value))
      throw new Error(`Missing Node-${key}; see docs/agents/node-review.md.`);
    return value;
  }

  const route = requireField('Behavior');
  if (route !== 'maintenance' && route !== 'adapter-only')
    throw new Error(
      'Route new orchestration to the contract and both engines.',
    );
  if (
    route === 'adapter-only' &&
    paths.some((file) => frozen.test(file) && !transport.test(file))
  )
    throw new Error('Frozen Node paths require maintenance evidence.');

  requireField('Reason');
  if (route === 'adapter-only') {
    requireField('Evidence');
    return route;
  }

  requireField('Owner');
  requireField('Release');
  const guarantee = /^(PROJECT\.md|docs\/[\w./-]+\.md) :: (.+)$/u.exec(
    requireField('Guarantee'),
  );
  if (!guarantee || !base.has(guarantee[1]))
    throw new Error('Cite a pre-existing document and the guarantee repaired.');
  const regression = /^(test\/[\w./-]+\.test\.js) :: (.+)$/u.exec(
    requireField('Regression'),
  );
  if (
    !regression ||
    !paths.includes(regression[1]) ||
    !testSource(regression[1]).includes(regression[2])
  )
    throw new Error('Name a regression case in a changed, retained Jest test.');
  return route;
}

/**
 * Read the actual PR range. No API pagination, path filters or rename hiding.
 * @param {string} eventPath - Runner-provided event file.
 * @returns {string} Route for the checked-out head.
 */
function review(eventPath) {
  const pr = JSON.parse(readFileSync(eventPath, 'utf8')).pull_request;
  /**
   * @param {...string} args - Fixed Git argv.
   * @returns {string} Git output.
   */
  const git = (...args) =>
    execFileSync('git', args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  const head = git('rev-parse', 'HEAD').trim();
  if (pr.head.sha !== head || !/^[a-f0-9]{40}$/u.test(pr.base.sha))
    throw new Error('Missing or stale PR range.');
  const base = git('merge-base', pr.base.sha, head).trim();
  const paths = git('diff', '--no-renames', '--name-only', '-z', base, head)
    .split('\0')
    .filter(Boolean);
  const files = git('ls-tree', '-rz', '--name-only', base).split('\0');
  return nodeRoute(paths, pr.body ?? '', new Set(files), (file) =>
    git('show', `${head}:${file}`),
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (!process.env.GITHUB_EVENT_PATH) throw new Error('PR event required.');
  console.log(`Node review: ${review(process.env.GITHUB_EVENT_PATH)}`);
}
