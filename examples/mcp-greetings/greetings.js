/**
 * @param {string} name - Recipient.
 * @returns {string} - Formatted greeting.
 */
function greeting(name) {
  if (!name.trim()) throw new Error('The greeting recipient is blank.');
  return `Hello, ${name.trim()}!`;
}

/**
 * @param {string[]} argv - Ordinary CLI arguments.
 * @returns {void}
 */
export function main(argv = process.argv) {
  process.stdout.write(`${greeting(argv.slice(2).join(' ') || 'world')}\n`);
}

/**
 * @param {{name: string}} input - Greeting input.
 * @returns {{message: string}} - Immediate greeting.
 */
export function greet({ name }) {
  // Activity diagnostics never become MCP messages.
  console.log('Preparing a greeting.');
  return { message: greeting(name) };
}

/**
 * @param {{name: string}} input - Workflow input.
 * @returns {string} - Greeting saved as durable output.
 */
export function archive({ name }) {
  return greeting(name);
}
