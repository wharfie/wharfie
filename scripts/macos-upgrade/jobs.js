import { basename, dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const CALENDAR = ['StartCalendarInterval', 'StartInterval'];
const TRIGGERS = [
  ...CALENDAR,
  'RunAtLoad',
  'KeepAlive',
  'StartOnMount',
  'WatchPaths',
  'QueueDirectories',
  'Sockets',
  'MachServices',
  'LaunchEvents',
];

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
 * @param {{plist: string, loaded: boolean, owned: Iterable<Record<string, any>>, paths: string[]}} context - Location, statement, profile jobs and private application paths.
 * @returns {{triggers: string[], sameApplication: boolean, issue: string | null}} - Redacted verdict.
 */
export function classifyJob(job, { plist, loaded, owned, paths }) {
  const triggers = TRIGGERS.filter((key) => {
    const value = job[key];
    return (
      value !== undefined &&
      value !== false &&
      !(typeof value === 'object' && Object.keys(value).length === 0)
    );
  });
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
  // A login item holding the reviewed definition is the profile's own job.
  if (profileJobs.some((own) => isDeepStrictEqual(own, job)))
    return verdict(null);
  if (profileJobs.some((own) => own.Label === job.Label))
    return verdict('job-label-reused');
  const startsWork = triggers.length > 0 || sameApplication;
  if (loaded) return verdict(startsWork ? 'job-still-active' : null);
  const returns = ['LaunchAgents', 'LaunchDaemons'].includes(
    basename(dirname(plist)),
  );
  return verdict(
    // `Disabled` is only a default that launchd can override, so it is no proof.
    returns && startsWork ? 'job-returns-at-login' : null,
  );
}
