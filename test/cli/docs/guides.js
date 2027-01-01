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
export async function rustExamples(name, page = '') {
  page ||= await readLeaf(`rust/${name}.md`);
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
    const logical = block.replace(/[ \t]*\\\n[ \t]*/gu, ' ');
    for (const [, command] of logical.matchAll(
      /"\$(?:app|next)" wharfie (.+)$/gmu,
    )) {
      const args = command.split(/\s+/u);
      const [group, action] = args;
      const flags = args.filter((word) => word.startsWith('--'));
      const matches = usage.filter(
        ([verb, subcommand]) =>
          verb === group &&
          (!['service', 'tools', 'admission'].includes(group) ||
            action === subcommand),
      );
      const valid = matches.some((words) => {
        const syntax = words.join(' ');
        const required =
          syntax.replace(/\[[^\]]*\]/gu, '').match(/--[\w-]+/gu) ?? [];
        const allowed = syntax.replace(/[[\]]/gu, '').split(' ');
        return (
          required.every((flag) => flags.includes(flag)) &&
          flags.every((flag) => {
            const index = allowed.indexOf(flag);
            if (index < 0) return false;
            const next = allowed[index + 1];
            if (!next || next.startsWith('--')) return true;
            const value = args[args.indexOf(flag) + 1];
            return !!value && !value.startsWith('--');
          })
        );
      });
      if (!valid) throw new Error(`Invalid Rust guide command: ${command}`);
      commands.push(command);
    }
  }
  expect(commands.length).toBeGreaterThan(0);
  return { page, commands };
}
