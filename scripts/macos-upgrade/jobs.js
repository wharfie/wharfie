import { basename, dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const CALENDAR = ['StartCalendarInterval', 'StartInterval'];
const TRIGGERS = [
  ...CALENDAR,
  'RunAtLoad',
  'KeepAlive',
  'OnDemand',
  'StartOnMount',
  'WatchPaths',
  'QueueDirectories',
  'Sockets',
  'MachServices',
  'LaunchEvents',
];

/**
 * @param {string} key - Property list trigger key.
 * @param {unknown} value - Property list value.
 * @returns {boolean} - Whether this key can cause launchd to start work.
 */
function triggersWork(key, value) {
  if (value === undefined || value === null) return false;
  // Legacy OnDemand=false is equivalent to KeepAlive=true; true does nothing.
  if (key === 'OnDemand') return value === false;
  // An empty StartCalendarInterval dict wildcards every field (every minute).
  if (key === 'StartCalendarInterval')
    return Array.isArray(value) ? value.length > 0 : value !== false;
  // KeepAlive implicitly implies RunAtLoad even as an empty dictionary.
  if (key === 'KeepAlive') return value !== false;
  return (
    value !== false &&
    !(typeof value === 'object' && Object.keys(value).length === 0)
  );
}

/**
 * @param {unknown} value - Property list value.
 * @returns {string[]} - Every nested string, including shell commands.
 */
function strings(value) {
  if (typeof value === 'string') return [value];
  return value && typeof value === 'object'
    ? Object.values(value).flatMap(strings)
    : [];
}

/**
 * Decide whether a job can still start the same work. Whether launchd has it
 * loaded is the operator's statement: this check never lists running jobs.
 * @param {Record<string, any>} job - Parsed definition.
 * @param {{plist: string, loaded: boolean, owned: Iterable<Record<string, any>>, ownedPaths?: Set<string>, claimedLabels?: Set<string>, paths: string[]}} context - Location, statement, profile jobs and private application paths.
 * @returns {{triggers: string[], sameApplication: boolean, issue: string | null}} - Redacted verdict.
 */
export function classifyJob(
  job,
  { plist, loaded, owned, ownedPaths, claimedLabels, paths },
) {
  const triggers = TRIGGERS.filter((key) => triggersWork(key, job[key]));
  const words = strings(job);
  const sameApplication = words.some((word) =>
    paths.some((path) => word.includes(path)),
  );
  const verdict = (/** @type {string | null} */ issue) => ({
    triggers,
    sameApplication,
    issue,
  });
  const profileJobs = [...owned];
  const folder = basename(dirname(plist));
  const ownProfileFile = ownedPaths?.has(plist) === true;
  // At most one installed LaunchAgents copy holding the reviewed definition
  // (or the profile's own file) is the profile's job, never a LaunchDaemon or
  // duplicate definition.
  if (
    (ownProfileFile || folder === 'LaunchAgents') &&
    !claimedLabels?.has(job.Label) &&
    profileJobs.some((own) => isDeepStrictEqual(own, job))
  ) {
    if (!ownProfileFile && typeof job.Label === 'string')
      claimedLabels?.add(job.Label);
    return verdict(null);
  }
  if (profileJobs.some((own) => own.Label === job.Label))
    return verdict('job-label-reused');
  const startsWork = triggers.length > 0 || sameApplication;
  if (loaded) return verdict(startsWork ? 'job-still-active' : null);
  const returns = ['LaunchAgents', 'LaunchDaemons'].includes(folder);
  return verdict(
    // `Disabled` is only a default that launchd can override, so it is no proof.
    returns && startsWork ? 'job-returns-at-login' : null,
  );
}
