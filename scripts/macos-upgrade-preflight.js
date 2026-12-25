import { resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { FileReader } from './macos-upgrade/files.js';
import { formatPreflight } from './macos-upgrade/format.js';
import { validatePlan } from './macos-upgrade/plan.js';
import { runPreflight } from './macos-upgrade/preflight.js';

const USAGE = `Usage: node scripts/macos-upgrade-preflight.js <step> --plan <file> [options]

Check one step of a macOS login worker upgrade or rollback. Read-only.

Steps:
  review   Compare the packages, profile and listed jobs before pausing
  replace  Also require the installed worker to be paused, drained and stopped
  handoff  Also require the candidate to be ready, paused and allowed access

Options:
  --plan <file>       Private upgrade plan
  --doctor <file>     Captured doctor --json (replace and handoff)
  --admission <file>  Captured admission status --json (replace and handoff)
  --after <file>      Saved --json report of the cleared replace step (handoff)
  --json              Print one JSON report
  --help              Show this help

Exit status: 0 cleared, 2 blocked, 1 the check could not run`;

/**
 * @param {string[]} args - Command arguments.
 * @returns {{help: boolean, json: boolean, plan: string, step: import('./macos-upgrade/preflight.js').Step, doctorPath?: string, admissionPath?: string, previousPath?: string}} - Complete request.
 */
function parse(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      plan: { type: 'string' },
      doctor: { type: 'string' },
      admission: { type: 'string' },
      after: { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  const step = /** @type {import('./macos-upgrade/preflight.js').Step} */ (
    positionals[0]
  );
  if (!values.help) {
    if (
      positionals.length !== 1 ||
      !['review', 'replace', 'handoff'].includes(step)
    )
      throw new TypeError('Choose one step: review, replace or handoff.');
    if (!values.plan) throw new TypeError('--plan is required.');
    if (step === 'review' && (values.doctor || values.admission))
      throw new TypeError('review reads no captured output.');
    if ((step === 'handoff') !== (values.after !== undefined))
      throw new TypeError('--after is required for handoff only.');
  }
  const path = (/** @type {string | undefined} */ value) =>
    value && resolve(value);
  return {
    help: values.help,
    json: values.json,
    plan: path(values.plan) ?? '',
    step,
    doctorPath: path(values.doctor),
    admissionPath: path(values.admission),
    previousPath: path(values.after),
  };
}

/**
 * @param {string[]} args - Command arguments.
 * @returns {Promise<number>} - Exit status.
 */
export async function main(args) {
  let request;
  try {
    request = parse(args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Invalid options.');
    console.error(USAGE);
    return 1;
  }
  if (request.help) {
    console.log(USAGE);
    return 0;
  }
  let plan;
  try {
    plan = new FileReader().json(request.plan, { secret: true });
  } catch {
    console.error(
      'The plan must be a private 0600 JSON file. Its path must not contain a symbolic link.',
    );
    return 1;
  }
  try {
    const report = await runPreflight({ ...request, plan: validatePlan(plan) });
    console.log(
      request.json ? JSON.stringify(report) : formatPreflight(report),
    );
    return report.cleared ? 0 : 2;
  } catch (error) {
    // Plan errors name a field. Anything else could contain a private path.
    console.error(
      error instanceof TypeError && error.message.startsWith('plan')
        ? error.message
        : 'The preflight could not run. No step is cleared.',
    );
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  process.exitCode = await main(process.argv.slice(2));
