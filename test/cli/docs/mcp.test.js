import { execFileSync } from 'node:child_process';
import { expect, it } from '@jest/globals';
import {
  getOperatorArgv,
  isOperatorInvocation,
} from '../../../src/cli/packaged/packaged-app-entry.js';
import { cliExamples } from './commands.js';

it('routes the Node MCP client to the tool-enabled operator', async () => {
  const { commands, page } = await cliExamples('mcp');
  expect(commands).toContain(
    'node ./bin/wharfie app package ./examples/mcp-greetings --json',
  );
  expect(commands).toContain('<app> wharfie inspect --run-id <run-id>');
  const { command, args } = JSON.parse(
    page.split('```json\n')[1].split('```')[0],
  ).mcpServers.greetings;
  const argv = ['node', command, ...args];
  expect(isOperatorInvocation(argv)).toBe(true);
  expect(args).toEqual(['wharfie', 'mcp']);

  // Only the opt-in entrypoint adds this command. Its --help exits the process.
  const help = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import main from './src/cli/packaged/with-mcp.js';
       await main(process.argv);`,
      ...getOperatorArgv(argv).slice(1),
      '--help',
    ],
    { cwd: new URL('../../..', import.meta.url), encoding: 'utf8' },
  );
  expect(help).toContain('Usage: wharfie mcp');
});
