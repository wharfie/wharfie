import { Command } from 'commander';

import { initApp } from '../../../packaging/application/init-app.js';
import { displayFailure } from '../../output/basic.js';

/**
 * @returns {Command} - Source-only onboarding for an existing CLI.
 */
export function createSourceAppInitCommand() {
  return new Command('init')
    .description(
      'Create wharfie.app.js for an existing ESM CLI in this directory',
    )
    .allowExcessArguments(false)
    .option(
      '--entry <file>',
      'Module exporting main(argv) (default: single package.json bin)',
    )
    .option(
      '--id <id>',
      'Lowercase kebab-case app ID (default: package.json name)',
    )
    .option(
      '--durable <export>',
      'Wire a one-step workflow to this activity and toDurableInput(args)',
    )
    .option(
      '--print',
      'Print proposed manifest source instead of creating a file',
    )
    .addHelpText(
      'after',
      `
Example: wharfie app init --entry ./src/cli.ts --id my-cli
Use a direct function export. Keep the module safe to import: Wharfie calls main itself.
Init never runs the CLI or replaces an existing manifest.`,
    )
    .action(async (options) => {
      try {
        const { id, main, source } = await initApp(options);
        if (options.print) {
          process.stdout.write(source);
          return;
        }
        const cli = './node_modules/.bin/wharfie app';
        const next = [
          `Created wharfie.app.js for ${id} (${main} → main).`,
          'Check that importing the module does not start the CLI. Then run:',
          `  ${cli} manifest .`,
          `  ${cli} package .`,
          'Set app to the printed executable path and append your usual arguments:',
          '  "$app"',
        ];
        if (options.durable) {
          next.push(
            'Try the workflow (append arguments after --):',
            '  "$app" wharfie run --name first-run --',
            'Optional on a matching Linux host with a lingering systemd user manager:',
            '  "$app" wharfie service install',
            '  "$app" wharfie service status --json',
            '  "$app" wharfie start --',
          );
        } else {
          next.push(
            'To promote later, export toDurableInput(args) and work(input), then preview:',
            `  ${cli} init --id ${id} --entry ${main} --durable work --print`,
            'Merge the proposed workflow into wharfie.app.js and package again.',
          );
        }
        process.stdout.write(`${next.join('\n')}\n`);
      } catch (error) {
        displayFailure(
          error instanceof Error
            ? error.message
            : 'Could not initialize this CLI.',
        );
        process.exitCode = 1;
      }
    });
}
