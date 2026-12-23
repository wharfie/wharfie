import { appendFileSync, existsSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import type { ActivityHandler } from '@wharfie/wharfie/app';

export function help(): void {
  process.stdout.write('Choose fixed, elapsed, gated or approval\n');
}

export function echoValue(value: unknown): unknown {
  return value;
}

type Put = { key: string; value: string; effectId?: string };

export const save: ActivityHandler<Put[]> = async (entries, runtime) => {
  appendFileSync('visits', 'save\n');
  const results = [];
  for (const [index, { key, value, effectId }] of entries.entries()) {
    runtime.logger.info('Storing value', { index });
    const result = await runtime.effects.request({
      effectId: effectId ?? `put-${index}`,
      capability: 'application-state',
      operation: 'put-if-absent',
      requestedReplayProperties: ['idempotent', 'transactional'],
      input: { key, value },
    });
    results.push(result.inserted);
  }
  return results;
};

// Let the process tests hold physical attempts open across a drain or crash.
export async function hold(name: string): Promise<string> {
  const parent = process.ppid;
  appendFileSync('visits', `${name}\n`);
  const deadline = Date.now() + 20_000;
  while (!existsSync('release')) {
    if (process.ppid !== parent || Date.now() >= deadline) {
      throw new Error('Test gate abandoned');
    }
    await setTimeout(20);
  }
  return name;
}
