import { readFile } from 'node:fs/promises';
import { expect } from '@jest/globals';

/** @param {string} file */
export function readDoc(file) {
  return readFile(new URL(`../../../${file}`, import.meta.url), 'utf8');
}

/** @param {string} file */
export async function readLeaf(file) {
  const hubs = file.startsWith('cli/')
    ? ['cli-reference']
    : ['rust-applications', 'rust-operations'];
  const pages = await Promise.all(
    hubs.map((hub) => readDoc(`docs/guides/${hub}.md`)),
  );
  for (const page of pages) {
    expect(page).toContain(`](${file}`);
  }
  return readDoc(`docs/guides/${file}`);
}

/**
 * Check fenced operator examples against the Rust resident's help, including
 * the additional usage lines printed by native and MCP builds. These commands
 * share the packaged Node prefix but accept different options.
 * @param {string} name
 */
export async function rustExamples(name) {
  const page = await readLeaf(`rust/${name}.md`);
  const help = await Promise.all(
    ['operator.rs', 'native.rs', 'native/tools.rs', 'native/mcp/usage.rs'].map(
      (file) => readDoc(`sdk/rust/resident/src/${file}`),
    ),
  );
  const usage = [...help.join('\n').matchAll(/<app> wharfie ([^"\n]+)/gu)].map(
    ([, line]) => line.split(' '),
  );
  const commands = [];
  for (const [, block] of page.matchAll(/^ *```sh\n([\s\S]*?)^ *```$/gmu)) {
    for (const [, command] of block.matchAll(
      /"\$(?:app|next)" wharfie (.+)$/gmu,
    )) {
      const [group, action] = command.split(' ');
      const flags = command.match(/--[\w-]+/gu) ?? [];
      const matches = usage.filter(
        ([verb, subcommand]) =>
          verb === group &&
          (!['service', 'tools', 'admission'].includes(group) ||
            action === subcommand),
      );
      expect(
        matches.map((words) => words.join(' ').match(/--[\w-]+/gu) ?? []),
      ).toContainEqual(expect.arrayContaining(flags));
      commands.push(command);
    }
  }
  expect(commands.length).toBeGreaterThan(0);
  return { page, commands };
}
