import { Command } from 'commander';

import { BUILDER } from '../../../packaging/inputs/declaration.js';
import { prepareInputs } from '../../../packaging/inputs/prepare.js';
import { displayFailure } from '../../output/basic.js';

/**
 * @returns {Command} - Builder-only check and opt-in staging command.
 */
export function createPrepareInputsCommand() {
  return new Command('prepare-inputs')
    .description(
      'Check wharfie.inputs.json and stage its files, npm packages and helpers for app package',
    )
    .argument('[dir]', 'Directory containing wharfie.inputs.json', '.')
    .allowExcessArguments(false)
    .option(
      '--out <name>',
      'Create this new directory in the project (default: check only)',
    )
    .option(
      '--capabilities',
      'Print the version and features that requires can select, without a project',
    )
    .addHelpText(
      'after',
      `
Example: wharfie app prepare-inputs --out prepared && wharfie app package prepared
Prints a JSON receipt of what is embedded and what each host must install.
Never runs app code, npm packages, install scripts or helpers.`,
    )
    .action(async (dir, options) => {
      try {
        const result = options.capabilities
          ? BUILDER
          : await prepareInputs(dir, options.out);
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } catch (error) {
        displayFailure(
          error instanceof Error ? error.message : 'Preparation failed.',
        );
        process.exitCode = 1;
      }
    });
}
