/**
 * Select the actual host binding, including nested activity commands.
 * @param {import('commander').Command} parent - Fresh host tree.
 * @param {string} name - Public child name.
 * @returns {import('commander').Command} - The mounted command.
 */
export function mountedCommand(parent, name) {
  const child = parent.commands.find((command) => command.name() === name);
  if (!child) throw new Error(`Missing ${parent.name()} ${name} command.`);
  return child;
}
