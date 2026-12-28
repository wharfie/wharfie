/* eslint-disable jsdoc/valid-types, jsdoc/require-returns-description -- TypeScript assertion signatures are not understood by the current JSDoc lint parser. */

/**
 * @typedef {{code: string, subject: string, message: string, nextStep: string}} Issue
 */

const REPEAT = 'Then repeat this step.';

/**
 * Fixed text for every refusal. Private paths, labels, plist contents and
 * system tool output never reach a report.
 * @type {Record<string, [message: string, nextStep: string]>}
 */
const CATALOG = {
  'file-unverified': [
    'A listed file is missing, unreadable or not safely owned.',
    `Use canonical absolute paths to regular files that only you can change. Keep captured output at mode 0600. ${REPEAT}`,
  ],
  'changed-during-check': [
    'An input changed while it was being checked.',
    'Stop whatever is changing the deployment, then repeat this step.',
  ],
  'artifact-mismatch': [
    'The executable does not match its artifact record and embedded identity.',
    'Use the executable and .artifact.json from the same package output.',
  ],
  'artifact-unsupported': [
    'The embedded identity could not be read without running the executable.',
    'Repackage with a supported Wharfie build. Do not infer the revision from a file name.',
  ],
  'artifact-not-allowed': [
    'The login profile does not allow this exact executable.',
    'Render the launcher with both artifact IDs, review the difference and replace it.',
  ],
  'release-copy-required': [
    'The plan names the installed executable instead of a retained copy.',
    'Keep a separate private copy of each release. Rollback needs both.',
  ],
  'same-release': [
    'Both sides of the plan are the same executable or revision.',
    'Check which package belongs to each side of the plan.',
  ],
  'app-mismatch': [
    'A release belongs to a different application than the profile.',
    'Select packages of the same application as the login profile.',
  ],
  'supervision-unsupported': [
    'A release cannot enroll a supervised worker.',
    'Use builds with volume-bound supervision, at least one activity and an uncertainty policy for every activity.',
  ],
  'target-mismatch': [
    'A release was not built for this Mac.',
    'Package the application for this macOS architecture.',
  ],
  'signature-invalid': [
    'macOS could not verify the executable signature.',
    'Repackage it on macOS. The launcher refuses this file.',
  ],
  'signature-mismatch': [
    'The signature does not match the identity pinned by the profile.',
    'Sign with the pinned identity, or review a new profile for the new identity.',
  ],
  'signature-record-mismatch': [
    'The signature does not match how the package says it was signed.',
    'Repackage the release and keep its new record.',
  ],
  'profile-unverified': [
    'The login profile or one of its bound directories could not be verified.',
    'Restore the original directories and check the profile options. Do not point it at a new store.',
  ],
  'profile-changed': [
    'A launcher, supervisor or launchd file is missing or differs from the reviewed profile.',
    'Compare it with a new render. Restore any replaced directories or stores. The launcher must have mode 0700.',
  ],
  'stores-unverified': [
    'The launcher does not pin both existing local stores.',
    'Check the data root and restore the original stores before rendering the two-release launcher.',
  ],
  'executable-unexpected': [
    'The profile executable is not the release expected at this step.',
    'Before replacement it must be the installed release, and before handoff the candidate, with mode 0700.',
  ],
  'job-unlisted': [
    'The deployment directory contains another launchd job.',
    'Review it, then remove it or add it to otherJobs.',
  ],
  'job-unverified': [
    'A listed launchd job could not be read.',
    'Check the listed path. plutil must be able to convert the file to JSON, which excludes dates and binary data. An unreadable job is not proof that nothing else runs.',
  ],
  'job-still-active': [
    'A separate job can still start this work.',
    'Unload that job and confirm it has stopped. Update its loaded value in the plan.',
  ],
  'job-returns-at-login': [
    'A separate job is unloaded but will load again at the next login.',
    'Move its plist out of LaunchAgents or LaunchDaemons and update the plan.',
  ],
  'job-label-reused': [
    'Another job definition uses a label that belongs to this profile.',
    'Keep one definition for each label and remove the other.',
  ],
  'helper-unverified': [
    'A listed helper could not be verified.',
    'Use canonical paths without links in the profile and plan. Each helper must be a regular file writable only by its owner.',
  ],
  'calendar-reset-unreviewed': [
    'A changed calendar needs an explicit new boundary.',
    'Review each changed schedule, then list exactly those IDs in acceptedResets.',
  ],
  'calendar-limit': [
    'The two releases have too many schedules for one local handoff.',
    'Reduce the number of distinct schedule names across both releases.',
  ],
  'observation-missing': [
    'This step needs captured doctor and admission status output.',
    'Run launch.sh capture doctor and launch.sh capture admission with the release named here.',
  ],
  'observation-invalid': [
    'The captured output does not verify this release, application and pair of stores.',
    'Run launch.sh capture doctor and launch.sh capture admission again from this profile. Both releases need doctor.',
  ],
  'observation-stale': [
    'The captured output is too old or dated in the future.',
    'Check the clock and capture doctor and admission status again.',
  ],
  'observations-disagree': [
    'The worker changed between the two captured outputs.',
    'Wait for it to settle and capture both again.',
  ],
  'service-managed': [
    'Another service manager owns this worker or its pause.',
    'Finish the change with the service commands. This check covers login profiles only.',
  ],
  'worker-not-stopped': [
    'The worker is not recorded as stopped with its authority released.',
    'Signal the worker parent with TERM and wait for STOPPED and RELEASED. After a crash, recover the coordinator, then start and stop the installed release. It stays paused.',
  ],
  'worker-not-ready': [
    'The candidate is not confirmed ready and idle.',
    'Wait for doctor to report READY for the candidate revision. A startup delay is not proof that the worker exited.',
  ],
  'supervisor-unconfirmed': [
    'The candidate is not attached to its supervising parent.',
    'Start it from the login profile with a fresh enrollment.',
  ],
  'admission-not-paused': [
    'Admission is not paused by the installed release.',
    'Pause with the installed worker running. A barrier without a paused revision needs coordinator recovery.',
  ],
  'admission-changed': [
    'Admission changed after the replacement was cleared.',
    'Stop the candidate, restore the installed executable and repeat the replace step.',
  ],
  'work-outstanding': [
    'Accepted work has not settled.',
    'Let it drain. Inspect and resolve blocked runs before switching.',
  ],
  'calendar-not-current': [
    'The installed release does not own every one of its calendars, or one is more than 366 days behind.',
    'Inspect admission status and the cursor revisions before stopping it.',
  ],
  'calendar-reset-mismatch': [
    'The worker and the packages disagree about which calendars changed.',
    'Do not hand off. Check that both releases in the plan are the ones that ran.',
  ],
  'calendar-not-transferable': [
    'A calendar is not held by the paused release.',
    'Do not hand off. Inspect admission status for the unexpected owner.',
  ],
  'access-check-missing': [
    'The release needs protected access but the profile has no access check.',
    'Add accessCheck to the profile. A terminal probe or signature cannot answer for the login job.',
  ],
  'permission-unconfirmed': [
    'The candidate has no current answer from its own login job.',
    'Start the .access job, respond to any macOS prompt and check again.',
  ],
  'permission-denied': [
    'The candidate login job was denied required access.',
    'Review Privacy & Security for this executable, then start the .access job again.',
  ],
  'permission-lost': [
    'The installed release had this access and the candidate does not.',
    'Keep admission paused. Grant access to the candidate or restore the installed release.',
  ],
  'previous-review-invalid': [
    'The saved replace report is unreadable, edited, expired or was not cleared.',
    'Use the current cleared replace report. If it is gone or expired, stop the candidate, restore the installed executable and repeat that step.',
  ],
  'changed-since-review': [
    'A package, profile, job, helper, plan entry or macOS itself changed after replacement was cleared.',
    'Stop the candidate, restore the installed executable and repeat the replace step.',
  ],
};

/** A refusal with a fixed public reason and no private detail. */
export class Refusal extends Error {
  /** @param {string} code - Catalog code. */
  constructor(code) {
    super(code);
    this.code = code;
  }
}

/**
 * @param {unknown} condition - Verified fact.
 * @param {string} code - Catalog code when it does not hold.
 * @returns {asserts condition}
 */
export function check(condition, code) {
  if (!condition) throw new Refusal(code);
}

/** Collect independent refusals, so one run explains everything it can. */
export class Issues {
  constructor() {
    /** @type {Issue[]} */
    this.items = [];
  }

  /**
   * @param {string} code - Catalog code.
   * @param {string} subject - Plan entry, never its value.
   */
  add(code, subject) {
    if (this.items.some((row) => row.code === code && row.subject === subject))
      return;
    const [message, nextStep] = CATALOG[code];
    this.items.push({ code, subject, message, nextStep });
  }

  /**
   * An unexpected failure is an unverified fact, not a crash or a pass.
   * @template T
   * @param {string} subject - Plan entry being verified.
   * @param {string} fallback - Code for any other failure.
   * @param {() => T | Promise<T>} work - Fact to establish.
   * @returns {Promise<T | undefined>} - Verified fact, if any.
   */
  async attempt(subject, fallback, work) {
    try {
      return await work();
    } catch (error) {
      this.add(error instanceof Refusal ? error.code : fallback, subject);
      return undefined;
    }
  }
}
