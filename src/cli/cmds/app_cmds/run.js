import { buffer as streamToBuffer } from 'node:stream/consumers';
import { Command } from 'commander';

import {
  runLocalApp,
  stringifyJson,
} from '../../../packaging/application/local-app.js';
import { displayFailure } from '../../output/basic.js';

/**
 * @param {string} activityName - activityName.
 * @param {{ dir?: string, input?: string, callerMetadata?: string, pretty?: boolean }} options - options.
 */
async function runActivity(activityName, options) {
  // Only this action owns the fallback input. Decode once, after EOF, so a
  // multibyte character can span reads without changing the activity payload.
  let stdinInput;
  if (options.input === undefined && !process.stdin.isTTY) {
    const bytes = await streamToBuffer(process.stdin);
    stdinInput = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  }
  const { result } = await runLocalApp({
    dir: options.dir,
    allowEmbedded: typeof options.dir !== 'string' || !options.dir.trim(),
    activityName,
    inputInput: options.input,
    callerMetadataInput: options.callerMetadata,
    stdinInput,
  });

  process.stdout.write(`${stringifyJson(result, options)}\n`);
}

/**
 * Build one source application activity command. The returned Commander leaf
 * is never shared between parent programs.
 * @returns {Command} - Fresh local activity command.
 */
export function createSourceAppRunCommand() {
  return new Command('run')
    .description('Invoke an activity from source or this SEA artifact')
    .argument('<activityName>', 'Activity name to invoke')
    .option(
      '--dir <dir>',
      'Directory containing wharfie.app.js or wharfie.app.json',
    )
    .option('--input <json>', 'Activity input JSON (default: stdin JSON or {})')
    .option('--caller-metadata <json>', 'Caller metadata JSON (default: {})')
    .option('--json', 'Output JSON (default)')
    .option('--no-pretty', 'Disable pretty JSON output')
    .action(async (activityName, options) => {
      try {
        await runActivity(activityName, options);
      } catch (err) {
        displayFailure(err);
        process.exitCode = 1;
      }
    });
}
