/**
 * @typedef {(chunk: string | Uint8Array, encoding?: NodeJS.BufferEncoding | (() => void), callback?: (() => void)) => boolean} StreamWrite
 */

/**
 * Keep application diagnostics on stderr while the host owns stdout for a
 * receipt or an MCP session. Reserve once around all concurrent session work.
 * @template T
 * @param {() => Promise<T>} operation - Work requiring exclusive use of stdout.
 * @returns {Promise<T>} - Operation result.
 */
export async function withOperatorStdoutReserved(operation) {
  const originalStdoutWrite = process.stdout.write;
  const stderrWrite = process.stderr.write;
  /** @type {StreamWrite} */
  const redirectedWrite = function redirectedWrite(chunk, encoding, callback) {
    const resolvedEncoding =
      typeof encoding === 'string' ? encoding : undefined;
    let resolvedCallback = typeof encoding === 'function' ? encoding : callback;
    if (typeof resolvedCallback !== 'function') resolvedCallback = undefined;
    return /** @type {StreamWrite} */ (stderrWrite).call(
      process.stderr,
      chunk,
      resolvedEncoding,
      resolvedCallback,
    );
  };

  process.stdout.write = /** @type {typeof process.stdout.write} */ (
    redirectedWrite
  );
  try {
    return await operation();
  } finally {
    process.stdout.write = originalStdoutWrite;
  }
}
