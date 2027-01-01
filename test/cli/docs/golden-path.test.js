import { describe, expect, it } from '@jest/globals';

import { promises as fsp } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { checkExamples } from './commands.js';
import { createSourceAppCommand } from '../../../src/cli/cmds/app.js';
import { createSourceOpsCommand } from '../../../src/cli/cmds/ops.js';
import { createProgram as createPackagedOperatorProgram } from '../../../src/cli/packaged/index.js';
import {
  isOperatorInvocation,
  OPERATOR_NAMESPACE,
} from '../../../src/cli/packaged/packaged-app-entry.js';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

/**
 * @param {import('commander').Command} parent
 * @param {string} name
 * @returns {import('commander').Command}
 */
function findCommand(parent, name) {
  const command = parent.commands.find(
    (candidate) => candidate.name() === name,
  );
  if (!command) {
    throw new Error(`Expected '${parent.name()} ${name}' command.`);
  }
  return command;
}

/**
 * @param {import('commander').Command} command
 * @param {{
 *   name: string,
 *   arguments?: Array<{name: string, required: boolean, variadic: boolean}>,
 *   options: string[],
 *   requiredOptions?: string[]
 * }} expected
 */
function expectCommandShape(
  command,
  { name, arguments: expectedArguments = [], options, requiredOptions = [] },
) {
  expect(command.name()).toBe(name);
  expect(
    command.registeredArguments.map((argument) => ({
      name: argument.name(),
      required: argument.required,
      variadic: argument.variadic,
    })),
  ).toEqual(expectedArguments);
  expect(command.options.map((option) => option.long).sort()).toEqual(
    [...options].sort(),
  );
  expect(
    command.options
      .filter((option) => option.mandatory)
      .map((option) => option.long)
      .sort(),
  ).toEqual([...requiredOptions].sort());
}

describe('docs command surface', () => {
  it('keeps every steady-file golden-path invocation on the mounted command surface', async () => {
    const document = await fsp.readFile(
      path.join(repoRoot, 'docs/guides/golden-path.md'),
      'utf8',
    );
    await checkExamples(document);
    const normalized = document
      .replace(/\\\s*\n\s*/g, ' ')
      .replace(/\s+/g, ' ');

    expect(normalized).toContain(
      'node ./examples/steady-file/local.js /absolute/path/to/artifact.tar',
    );
    expect(normalized).toContain(
      'node ./bin/wharfie app manifest ./examples/steady-file',
    );
    expect(normalized).toContain(
      'node ./bin/wharfie ops start --dir ./examples/steady-file --json -- /absolute/path/to/artifact.tar',
    );
    expect(normalized).toContain(
      `node ./bin/wharfie ops start --dir ./examples/steady-file --workflow verify-stable --input '{"path":"/absolute/path/to/artifact.tar"}' --idempotency-key artifact-build-42 --json`,
    );
    expect(normalized).toContain(
      'node ./bin/wharfie ops worker --dir ./examples/steady-file',
    );
    expect(normalized).toContain(
      'node ./bin/wharfie ops inspect --run-id <run-id> --json',
    );
    expect(normalized).toContain(
      'node ./bin/wharfie ops output --app-id steady-file-demo --run-id <run-id> --confirm-sensitive-output --json',
    );
    expect(normalized).toContain(
      'node ./bin/wharfie app package ./examples/steady-file --target node24.13.1-darwin-arm64 --json',
    );
    expect(document).toContain('--target node24.13.1-linux-x64-glibc');
    expect(document).toContain('--target node24.13.1-linux-arm64-glibc');
    expect(normalized).toContain(
      '<steady-file-artifact> /absolute/path/to/artifact.tar',
    );
    expect(normalized).toContain(
      '<steady-file-artifact> wharfie start --json -- /absolute/path/to/artifact.tar',
    );
    expect(normalized).toContain('<steady-file-artifact> wharfie worker');
    expect(normalized).toContain(
      '<steady-file-artifact> wharfie output --run-id <run-id> --confirm-sensitive-output --json',
    );
    expect(normalized).toContain(
      '<steady-file-a> wharfie start --json -- /absolute/path/to/artifact.tar',
    );
    expect(normalized).toContain(
      '<steady-file-a> wharfie list --limit 10 --json',
    );
    expect(normalized).toContain(
      '<steady-file-a> wharfie inspect --run-id <run-id> --json',
    );
    expect(normalized).toContain(
      '<steady-file-a> wharfie service status --json',
    );
    expect(normalized).toContain(
      '<steady-file-a> wharfie service install --json',
    );
    expect(normalized).toContain(
      '<steady-file-b> wharfie service update --json',
    );
    expect(normalized).toContain(
      '<steady-file-b> wharfie service rollback --json',
    );
    expect(normalized).toContain(
      '<steady-file-a> wharfie service uninstall --json',
    );
    expect(normalized).toContain(
      '<steady-file-a> wharfie service prune --json',
    );
    expect(normalized).toContain(
      '<steady-file-a> wharfie service purge --confirm-data-loss steady-file-demo --json',
    );

    await expect(
      fsp.access(path.join(repoRoot, 'examples', 'steady-file', 'local.js')),
    ).resolves.toBeUndefined();
    expect(OPERATOR_NAMESPACE).toBe('wharfie');
    expect(
      isOperatorInvocation([
        'node',
        '<steady-file-artifact>',
        '/absolute/path/to/artifact.tar',
      ]),
    ).toBe(false);
    expect(
      isOperatorInvocation([
        'node',
        '<steady-file-artifact>',
        'wharfie',
        'start',
      ]),
    ).toBe(true);

    const sourceApp = createSourceAppCommand();
    expect(sourceApp.name()).toBe('app');
    expectCommandShape(findCommand(sourceApp, 'manifest'), {
      name: 'manifest',
      arguments: [{ name: 'dir', required: false, variadic: false }],
      options: ['--json', '--no-pretty'],
    });
    expectCommandShape(findCommand(sourceApp, 'prepare-inputs'), {
      name: 'prepare-inputs',
      arguments: [{ name: 'dir', required: false, variadic: false }],
      options: ['--out', '--capabilities'],
    });
    expectCommandShape(findCommand(sourceApp, 'package'), {
      name: 'package',
      arguments: [{ name: 'dir', required: false, variadic: false }],
      options: [
        '--output-dir',
        '--target',
        '--macos-signing-identity',
        '--self-deployable',
        '--json',
        '--no-pretty',
      ],
    });

    const sourceOps = createSourceOpsCommand();
    expect(sourceOps.name()).toBe('ops');
    expectCommandShape(findCommand(sourceOps, 'start'), {
      name: 'start',
      arguments: [{ name: 'appArgs', required: false, variadic: true }],
      options: [
        '--dir',
        '--workflow',
        '--idempotency-key',
        '--input',
        '--caller-metadata',
        '--json',
      ],
    });
    expectCommandShape(findCommand(sourceOps, 'worker'), {
      name: 'worker',
      options: ['--dir'],
    });
    expectCommandShape(findCommand(sourceOps, 'inspect'), {
      name: 'inspect',
      options: ['--run-id', '--timing', '--json'],
    });
    expectCommandShape(findCommand(sourceOps, 'output'), {
      name: 'output',
      options: ['--app-id', '--run-id', '--confirm-sensitive-output', '--json'],
    });
    const sourceCoordinator = findCommand(sourceOps, 'coordinator');
    expectCommandShape(sourceCoordinator, {
      name: 'coordinator',
      options: [],
    });
    expectCommandShape(findCommand(sourceCoordinator, 'inspect'), {
      name: 'inspect',
      options: ['--app-id', '--json'],
      requiredOptions: ['--app-id'],
    });
    expectCommandShape(findCommand(sourceCoordinator, 'takeover'), {
      name: 'takeover',
      options: [
        '--app-id',
        '--inspection-file',
        '--coordinator-id',
        '--request-id',
        '--confirm-authority-replacement',
        '--json',
      ],
      requiredOptions: [
        '--app-id',
        '--inspection-file',
        '--coordinator-id',
        '--request-id',
      ],
    });

    const packagedOperator = createPackagedOperatorProgram();
    expect(packagedOperator.name()).toBe('wharfie');
    for (const operator of [sourceOps, packagedOperator]) {
      expectCommandShape(findCommand(operator, 'admission'), {
        name: 'admission',
        arguments: [{ name: 'action', required: true, variadic: false }],
        options: [
          '--if-version',
          '--from-revision',
          '--reset-schedule',
          '--timing',
          '--json',
          ...(operator === sourceOps ? ['--dir'] : []),
        ],
      });
      expectCommandShape(findCommand(operator, 'run-now'), {
        name: 'run-now',
        options: [
          '--schedule',
          '--idempotency-key',
          '--json',
          ...(operator === sourceOps ? ['--dir'] : []),
        ],
        requiredOptions: ['--schedule', '--idempotency-key'],
      });
    }
    expectCommandShape(findCommand(packagedOperator, 'run'), {
      name: 'run',
      arguments: [{ name: 'appArgs', required: false, variadic: true }],
      options: ['--name'],
      requiredOptions: ['--name'],
    });
    const packagedActivity = findCommand(packagedOperator, 'activity');
    expectCommandShape(packagedActivity, {
      name: 'activity',
      options: [],
    });
    expectCommandShape(findCommand(packagedActivity, 'run'), {
      name: 'run',
      options: [
        '--activity',
        '--input',
        '--caller-metadata',
        '--idempotency-key',
        '--json',
      ],
    });
    expectCommandShape(findCommand(packagedOperator, 'start'), {
      name: 'start',
      arguments: [{ name: 'appArgs', required: false, variadic: true }],
      options: [
        '--workflow',
        '--idempotency-key',
        '--input',
        '--caller-metadata',
        '--json',
      ],
    });
    expectCommandShape(findCommand(packagedOperator, 'worker'), {
      name: 'worker',
      options: ['--enroll-supervisor', '--supervised'],
    });
    expectCommandShape(findCommand(packagedOperator, 'list'), {
      name: 'list',
      options: ['--limit', '--cursor', '--json'],
    });
    expectCommandShape(findCommand(packagedOperator, 'inspect'), {
      name: 'inspect',
      options: ['--run-id', '--timing', '--json'],
    });
    expectCommandShape(findCommand(packagedOperator, 'output'), {
      name: 'output',
      options: ['--run-id', '--confirm-sensitive-output', '--json'],
    });
    const packagedCoordinator = findCommand(packagedOperator, 'coordinator');
    expectCommandShape(packagedCoordinator, {
      name: 'coordinator',
      options: [],
    });
    expectCommandShape(findCommand(packagedCoordinator, 'inspect'), {
      name: 'inspect',
      options: ['--json'],
    });
    const packagedTakeover = findCommand(packagedCoordinator, 'takeover');
    expectCommandShape(packagedTakeover, {
      name: 'takeover',
      options: [
        '--inspection-file',
        '--inspection-stdin',
        '--drain-guard',
        '--coordinator-id',
        '--request-id',
        '--confirm-authority-replacement',
        '--json',
      ],
      requiredOptions: ['--coordinator-id', '--request-id'],
    });
    expect(packagedTakeover.helpInformation()).not.toContain('--drain-guard');
    const packagedService = findCommand(packagedOperator, 'service');
    expectCommandShape(packagedService, {
      name: 'service',
      options: [],
    });
    for (const action of [
      'install',
      'status',
      'converge',
      'update',
      'rollback',
      'uninstall',
      'prune',
    ]) {
      const command = findCommand(packagedService, action);
      const guarded = ['status', 'converge'].includes(action);
      expectCommandShape(command, {
        name: action,
        options:
          action === 'update'
            ? ['--json', '--drain', '--drain-from', '--drain-guard']
            : guarded
              ? ['--json', '--retained-transition']
              : ['--json'],
      });
      if (action === 'update')
        expect(command.helpInformation()).not.toContain('--drain-guard');
      if (guarded)
        expect(command.helpInformation()).not.toContain(
          '--retained-transition',
        );
    }
    expectCommandShape(findCommand(packagedService, 'purge'), {
      name: 'purge',
      options: ['--confirm-data-loss', '--json'],
    });
  });
});
