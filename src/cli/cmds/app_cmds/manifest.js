import { Command } from 'commander';

import { stringifyAppManifest } from '../../../contracts/app-manifest.js';
import { loadAppForCommand } from '../../../packaging/application/local-app.js';
import { displayFailure } from '../../output/basic.js';

/**
 * @param {string | undefined} dir - App directory.
 * @param {{ json?: boolean, pretty?: boolean }} options - options.
 */
async function printManifest(dir, options) {
  const { manifest } = await loadAppForCommand({
    dir,
    allowEmbedded: typeof dir !== 'string' || !dir.trim(),
  });

  const output = stringifyAppManifest(manifest, {
    pretty: options.pretty,
  });

  process.stdout.write(`${output}\n`);
}

/**
 * Build one source application-manifest command. Commander commands retain
 * mutable parent and parse state, so every program tree must own a fresh leaf.
 * @returns {Command} - Fresh manifest command.
 */
export function createSourceAppManifestCommand() {
  return new Command('manifest')
    .description(
      'Print the compiled public manifest from source or this SEA artifact',
    )
    .argument(
      '[dir]',
      'Directory containing wharfie.app.js or wharfie.app.json (default: cwd)',
    )
    .option('--json', 'Output JSON (default)')
    .option('--no-pretty', 'Disable pretty JSON output')
    .action(async (dir, options) => {
      try {
        await printManifest(dir, options);
      } catch (err) {
        displayFailure(err);
        process.exitCode = 1;
      }
    });
}
