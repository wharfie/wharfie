import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

export function main() {}

/**
 * @param {{value: number, wait?: boolean, padding?: string}} input
 * @param {{logger: {info: (message: string) => void}, signal: AbortSignal}} runtime
 */
export async function increment(input, runtime) {
  const root = process.env.TRUSTED_NODE_TEST_ROOT;
  if (!root) throw new Error('Physical execution outside a worker.');
  appendFileSync(join(root, 'entries'), `${input.value}\n`, { flush: true });
  runtime.logger.info('Physical counter entry');
  if (input.wait) {
    await new Promise((resolve) =>
      runtime.signal.addEventListener('abort', resolve, { once: true }),
    );
    throw runtime.signal.reason;
  }
  return {
    value: input.value + 1,
    pid: process.pid,
    ...(input.padding && { padding: input.padding }),
  };
}
