import { Command } from 'commander';

import entrypoint from './index.js';
import { loadEmbeddedDurableExecution } from './lib/durable-execution.js';

/**
 * Only manifests declaring tools select this entry point at package time.
 * @param {string[]} argv - Operator argv.
 * @param {Parameters<typeof entrypoint>[1]} options - Packaged application seams.
 * @returns {Promise<void>} - Resolves when the command completes.
 */
export default function withMcp(argv, options) {
  const mcpCommand = new Command('mcp')
    .description('Serve this application’s declared MCP tools over stdio')
    .allowExcessArguments(false)
    .action(async () => {
      const { serveMcp } =
        await import('../../../runtime/services/mcp-server.js');
      const { execution } = await loadEmbeddedDurableExecution();
      await serveMcp(execution);
    });
  return entrypoint(argv, { ...options, mcpCommand });
}
