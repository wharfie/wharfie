import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const binPath = fileURLToPath(new URL('../../bin/wharfie', import.meta.url));

/**
 * Leave the event loop free to serve reads while the CLI is running.
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @param {string} [cwd]
 * @param {number} [timeout]
 */
export function startCli(args, env, cwd = repoRoot, timeout) {
  const child = spawn(process.execPath, [binPath, ...args], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout,
    killSignal: 'SIGKILL',
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
  });
  const output = () => ({ stdout, stderr });
  const exited = once(child, 'close').then(([code, signal]) => ({
    code,
    signal,
    ...output(),
  }));
  // Observe a spawn failure even if the test is still checking readiness.
  exited.catch(() => undefined);
  return { child, exited, output };
}

/**
 * Allow the CLI to finish its own 10s store-host wait before enforcing a bound.
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @param {string} [cwd]
 */
export async function runCliAsync(args, env, cwd) {
  const runner = startCli(args, env, cwd, 20_000);
  const exit = await runner.exited;
  if (exit.signal) {
    throw new Error(
      `wharfie ${args.join(' ')} stopped: ${JSON.stringify(exit)}`,
    );
  }
  return exit;
}
