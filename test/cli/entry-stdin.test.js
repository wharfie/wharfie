/* eslint-env jest */

import { Readable } from 'node:stream';
import { jest } from '@jest/globals';

const runLocalApp = jest.fn(async () => ({ result: {} }));
jest.unstable_mockModule(
  '../../src/packaging/application/local-app.js',
  () => ({
    runLocalApp,
    stringifyJson: JSON.stringify,
  }),
);
const { createSourceAppRunCommand } =
  await import('../../src/cli/cmds/app_cmds/run.js');

it('leaves stdin for its owner and decodes a split character only after EOF', async () => {
  const original = Object.getOwnPropertyDescriptor(process, 'stdin');
  if (!original) throw new Error('Expected process.stdin');
  const stdout = jest.spyOn(process.stdout, 'write').mockReturnValue(true);
  const json = '{"who":"€"}';
  const bytes = Buffer.from(json);
  const split = bytes.indexOf(0xe2) + 1;
  const stdin = Object.assign(
    Readable.from([bytes.subarray(0, split), bytes.subarray(split)]),
    { isTTY: true },
  );
  Object.defineProperty(process, 'stdin', { configurable: true, value: stdin });
  const args = ['node', 'run', 'echo-event'];
  try {
    await createSourceAppRunCommand().parseAsync(args);
    expect(runLocalApp).toHaveBeenLastCalledWith(
      expect.objectContaining({ stdinInput: undefined }),
    );
    stdin.isTTY = false;
    await createSourceAppRunCommand().parseAsync([...args, '--input', '{}']);
    expect(stdin.readableDidRead).toBe(false);
    await createSourceAppRunCommand().parseAsync(args);
    expect(stdin.readableEnded).toBe(true);
    expect(runLocalApp).toHaveBeenLastCalledWith(
      expect.objectContaining({ stdinInput: json }),
    );
  } finally {
    stdout.mockRestore();
    Object.defineProperty(process, 'stdin', original);
  }
});
