import { spawn } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import type { ActivityHandler, JsonValue } from '@wharfie/wharfie/app';

// A Commander-style export. Libraries can read argv during initialization,
// before the host even calls parseAsync.
const initialArgs = process.argv.slice(2);
export const help = {
  async parseAsync(argv: string[]): Promise<void> {
    const { positionals } = parseArgs({ allowPositionals: true });
    if (!positionals.length) {
      process.stdout.write('Choose fixed, elapsed, gated or approval\n');
      return;
    }
    const home = process.env.HOME;
    process.stdout.write(
      JSON.stringify({ initialArgs, argv, positionals, home }),
    );
  },
};

export function echoValue(value: unknown): unknown {
  return value;
}

// Exercise values generated after admission, when the ledger will wrap
// them in a larger event than the activity's wire message.
export const nested: ActivityHandler<{ depth: number; kind: string }> = async (
  { depth, kind },
  runtime,
) => {
  let value: JsonValue = true;
  for (let i = 0; i < depth; i++) value = [value];
  if (kind === 'log') {
    runtime.logger.info('Nested', { value });
    return true;
  }
  if (kind === 'put') {
    const result = await runtime.effects.request({
      effectId: 'nested',
      capability: 'application-state',
      operation: 'put-if-absent',
      requestedReplayProperties: ['idempotent', 'transactional'],
      input: { key: 'nested', value },
    });
    return result.inserted;
  }
  return value;
};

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

// Stay busy until the test releases it, then request the first write.
export const heldSave: ActivityHandler<Put[]> = async (entries, runtime) => {
  hold('held');
  if (existsSync('extra-logs')) {
    for (let i = 0; i < 508; i++) runtime.logger.info('Waiting');
  }
  if (existsSync('exit-on-cancel')) {
    runtime.signal.addEventListener('abort', () => {
      appendFileSync('visits', 'aborted\n');
      process.exit(0);
    });
  }
  return await save(entries, runtime);
};

// Looking for a terminal opens both standard streams, which share one socket
// with the resident. The log is larger than what that socket can buffer.
export const styledSave: ActivityHandler<Put[]> = async (entries, runtime) => {
  if (process.stdin.isTTY || process.stdout.isTTY) {
    throw new Error('Unexpected terminal');
  }
  const results = await save(entries, runtime);
  runtime.logger.info('Large', { value: 'x'.repeat(512 * 1024) });
  return results;
};

// The limit of an error message falls inside the last character.
export function failLoudly(): never {
  throw new Error('x'.repeat(16_383) + '😀');
}

// Block the event loop and deliberately ignore parent death. The host has
// to stop this activity itself. The time limit only bounds a failed test.
export function hold(name: string): string {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  if (existsSync('with-helper')) {
    const helper = spawn('sleep', ['20'], {
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    if (!helper.pid) throw new Error('Test helper failed to start');
  }
  appendFileSync('visits', `${name}\n`);
  const deadline = Date.now() + 20_000;
  while (!existsSync('release')) {
    if (Date.now() >= deadline) throw new Error('Test gate abandoned');
    Atomics.wait(pause, 0, 0, 20);
  }
  return name;
}
