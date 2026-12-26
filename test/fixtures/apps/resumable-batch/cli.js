// eslint-disable-next-line import/no-unresolved -- resolved through the package self-reference or isolated-fixture bridge.
import { invokeActivity } from '@wharfie/wharfie/app';

/**
 * @param {string[]} [argv] - Node-style arguments; the first one is the mode.
 * @returns {Promise<void>}
 */
export async function main(argv = process.argv) {
  const result = await invokeActivity('advance', {
    input: { mode: argv[2] || 'drain' },
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
