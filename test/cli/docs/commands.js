import { expect } from '@jest/globals';
import { createProgram as source } from '../../../src/cli/entry.js';
import { createProgram as packaged } from '../../../src/cli/packaged/index.js';
import {
  getOperatorArgv,
  isOperatorInvocation,
} from '../../../src/cli/packaged/packaged-app-entry.js';
import { readLeaf } from './guides.js';

// Parse with the mounted commands, including options inherited from a group
// (deployment coordinator). Never dispatch a guide's operational actions.
/** @param {import('commander').Command} command */
function isolate(command) {
  command.exitOverride().configureOutput({ writeErr() {}, writeOut() {} });
  if (command.commands.length) {
    command.commands.forEach(isolate);
  } else {
    command.allowExcessArguments(false).action(() => {});
  }
  for (const option of command.options) {
    if (option.hidden) {
      command.on(`option:${option.name()}`, () => {
        throw new Error(`Private option: ${option.long}`);
      });
    }
  }
}

/**
 * Expand the reference's optional groups and give placeholders sample
 * values. Only argv is parsed; shell setup and redirection stay inert.
 * @param {string} line
 */
async function parseExample(line) {
  const words = line
    .replace(/^.*\| /u, '')
    .replace(/ > .+$/u, '')
    .replace(/^(?:node \.\/bin\/|\.\/node_modules\/\.bin\/)/u, '')
    .replace(/\[([^\]]+)\]/gu, '$1')
    .replace(/<1\.\.100>/gu, '50')
    .replace(/<[^>]+>(?:\.\.\.)?/gu, 'example')
    .replaceAll("'", '')
    .split(/\s+/u);
  const isSource = words[0] === 'wharfie';
  const config = process.env.CONFIG_DIR;
  const program = isSource
    ? source({
        pathsModule: { config: config ?? '', async createWharfiePaths() {} },
      })
    : packaged();
  const argv = ['node', ...words];
  if (isSource) expect(argv[1]).toBe(program.name());
  else expect(isOperatorInvocation(argv)).toBe(true);
  isolate(program);
  try {
    await program.parseAsync(isSource ? argv : getOperatorArgv(argv));
  } catch (cause) {
    throw new Error(`Invalid guide command: ${line}`, { cause });
  } finally {
    if (config === undefined) delete process.env.CONFIG_DIR;
    else process.env.CONFIG_DIR = config;
  }
}

/** @param {string} markdown */
export async function checkExamples(markdown) {
  const blocks = markdown.matchAll(
    /^ *```(?:bash|sh|text)\n([\s\S]*?)^ *```$/gmu,
  );
  const lines = [...blocks].flatMap(([, body]) =>
    body
      .replace(/[ \t]*\\\n[ \t]*/gu, ' ')
      .split('\n')
      .map((line) => line.trim()),
  );
  const commands = lines.filter((line) =>
    /^(?:wharfie |node \.\/bin\/wharfie |\.\/node_modules\/\.bin\/wharfie |(?:<[^>]+>|"\$artifact_path") wharfie |printf .* \| wharfie )/u.test(
      line,
    ),
  );
  expect(commands.length).toBeGreaterThan(0);
  for (const command of commands) await parseExample(command);
  return commands.join('\n');
}

/** @param {string} name */
export async function cliExamples(name) {
  const page = await readLeaf(`cli/${name}.md`);
  return { page, commands: await checkExamples(page) };
}
