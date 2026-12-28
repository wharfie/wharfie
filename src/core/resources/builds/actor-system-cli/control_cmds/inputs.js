import { Command } from 'commander';
import { unwrapModuleNamespace } from '../../../../lib/module-namespace.js';

/**
 * Show what a prepared app embeds and which helpers this host still needs.
 * The app's generated CLI module owns both answers, so ordinary apps gain no
 * manifest field, asset or revision input.
 * @param {{loadCliModule?: () => Promise<Record<string, any> | null> | Record<string, any> | null, write?: (text: string) => void}} [options] - Packaged application seams.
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
        const cli = unwrapModuleNamespace(await options.loadCliModule?.());
        const inspect = cli?.wharfieInputs;
        if (typeof inspect !== 'function') {
          process.stderr.write(
            'This app was packaged without prepared inputs.\n',
          );
          process.exitCode = 1;
          return;
        }
        const inputs = inspect();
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
