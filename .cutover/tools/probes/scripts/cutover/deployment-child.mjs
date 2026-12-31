/* Cutover-only. One owner of one durable root, in its own process. */

import { runActivation } from './deployment-activation.mjs';
import { runJournal } from './deployment-journal.mjs';

process.umask(0o077);

/**
 * @param {Record<string, any>} message - Result for the orchestrator.
 * @returns {Promise<void>} - Resolves once the message has left the process.
 */
const send = (message) =>
  new Promise((resolve, reject) => {
    if (!process.send) throw new Error('Run deployment.mjs instead.');
    process.send(message, undefined, undefined, (error) =>
      error ? reject(error) : resolve(),
    );
  });

/**
 * Keep every handle open: only SIGKILL, or losing the orchestrator, ends an
 * interrupted owner.
 * @param {string} at - Boundary that was reached.
 * @param {Record<string, any>} detail - Identities for the orchestrator.
 * @returns {Promise<never>} - Never settles.
 */
async function interrupted(at, detail) {
  setInterval(() => {}, 1 << 30);
  process.once('disconnect', () => process.kill(process.pid, 'SIGKILL'));
  await send({ kind: 'interrupted', at, ...detail });
  return await new Promise(() => {});
}

try {
  const options = JSON.parse(process.argv[2]);
  const run = options.kind === 'activation' ? runActivation : runJournal;
  await send({ kind: 'done', result: await run(options, interrupted) });
} catch (error) {
  await send({
    kind: 'fatal',
    error: error instanceof Error ? error.stack : String(error),
  });
  process.exitCode = 1;
}
// Exit only when nothing is left open. A leaked store or lock is a failure.
process.disconnect();
