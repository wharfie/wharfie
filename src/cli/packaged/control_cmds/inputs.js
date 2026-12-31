import { Command } from 'commander';
import { getAsset, isSea } from '../../../host/node-sea.js';
import { inspectHelpers } from '../../../host/package-input-helpers.js';
import { readPackageInputReceipt } from '../../../contracts/package-input-receipt.js';
import { readEmbeddedRevisionRuntimePair } from '../../../host/embedded/revision-runtime-assets.js';

/** @returns {Promise<Record<string, any> | null>} - Verified inventory, if prepared. */
async function readReceipt() {
  if (!isSea()) return null;
  const { revision, runtime } = await readEmbeddedRevisionRuntimePair();
  return readPackageInputReceipt(
    { appId: runtime.appId, assets: revision.inputs.assets },
    getAsset,
  );
}

/**
 * Show what a prepared app embeds and which helpers this host still needs.
 * @param {{readReceipt?: typeof readReceipt, write?: (text: string) => void}} [options] - Packaged application seams.
 * @returns {Command} - Fresh packaged inputs command.
 */
export function createPackagedInputsCommand(options = {}) {
  const write =
    options.write ??
    ((/** @type {string} */ text) => {
      process.stdout.write(text);
    });
  return new Command('inputs')
    .description(
      'Print embedded package inputs and check the helpers this host must provide',
    )
    .option('--json', 'Output JSON (default)')
    .option('--no-pretty', 'Disable pretty JSON output')
    .action(async ({ pretty }) => {
      try {
        const receipt = await (options.readReceipt ?? readReceipt)();
        if (!receipt) {
          process.stderr.write(
            'This app was packaged without prepared inputs.\n',
          );
          process.exitCode = 1;
          return;
        }
        const inputs = { ...receipt, host: inspectHelpers(receipt.install) };
        const blocked = inputs.host.some(
          (/** @type {{required: boolean, status: string}} */ helper) =>
            helper.required && helper.status !== 'verified',
        );
        write(`${JSON.stringify(inputs, null, pretty === false ? 0 : 2)}\n`);
        if (blocked) process.exitCode = 1;
      } catch {
        // Loader and filesystem errors can name private installation paths.
        process.stderr.write('Cannot inspect inputs.\n');
        process.exitCode = 1;
      }
    });
}
