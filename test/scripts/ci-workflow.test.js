/* eslint-env jest */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const workflow = readFileSync(
  new URL('../../.github/workflows/ci.yml', import.meta.url),
  'utf8',
);
const { scripts, jest: config } = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
);
const checks = {
  'test-ci': 'npm run lint',
  jest: 'npm run test:coverage',
  coverage: 'node test/ci-jest.js merge',
  'package-sea': 'npm run verify:package:sea',
  'soak-controller':
    'python3 -m unittest discover -s scripts/soak-controller/tests',
  'preview-dry-run': 'npm run verify:release:preview',
};
const prerequisites = Object.keys(checks);

/** @param {string} name */
function job(name) {
  const body = workflow.split(`\n  ${name}:\n`)[1]?.split(/\n {2}\S/u)[0];
  if (!body) throw new Error(`Missing CI job ${name}.`);
  return body;
}

describe('CI build contract', () => {
  it.each(Object.entries(checks))(
    'runs %s on a clean, pinned Linux checkout',
    (name, command) => {
      const body = job(name);
      expect(body).toContain('runs-on: ubuntu-26.04');
      expect(body).toMatch(/^ {4}timeout-minutes: [1-9]\d*$/mu);
      expect(body).not.toMatch(/^ {4}if:|continue-on-error:/mu);
      if (name === 'coverage') expect(body).toContain('    needs: jest\n');
      else expect(body).not.toContain('needs:');
      if (name !== 'jest') expect(body).not.toContain('strategy:');
      const steps = body.split('\n      - ').slice(1);
      const [checkout, setup, bootstrap, install, ...proofs] = steps;
      const proof = proofs.join('\n');
      expect(steps.slice(0, 4).join('\n')).not.toContain('if:');
      expect(checkout).toContain('uses: actions/checkout@');
      expect(checkout).toContain('persist-credentials: false');
      expect(setup).toContain('uses: actions/setup-node@');
      expect(setup).toContain("node-version-file: '.nvmrc'");
      expect(setup).toContain('package-manager-cache: false');
      expect(bootstrap).toContain('working-directory: ${{ runner.temp }}');
      expect(bootstrap).toContain('run: npm install --global --ignore-scripts');
      expect(bootstrap).toContain(
        "require('${GITHUB_WORKSPACE}/package.json').packageManager",
      );
      expect(install).toBe('run: npm ci');
      expect(proof).toContain(command);
      if (!['coverage', 'jest'].includes(name)) {
        expect(proof).not.toContain('if:');
        if (name !== 'test-ci') {
          expect(steps).toHaveLength(5);
          expect(proof.trim().split('\n').at(-1)?.trim()).toBe(
            `run: ${command}`,
          );
        }
      }
      if (name === 'soak-controller') {
        expect(proof).toContain("PYTHONDONTWRITEBYTECODE: '1'");
      }
    },
  );

  it('keeps the checkout index available to layout lint on RWX', () => {
    const push = readFileSync(
      new URL('../../.rwx/push.yaml', import.meta.url),
      'utf8',
    );
    const checkout = push.split('  - key: code\n')[1]?.split('\n  - key:')[0];
    expect(checkout).toContain('ref: ${{ init.commit-sha }}');
    expect(checkout).toMatch(/^ {6}preserve-git-dir: true$/mu);
  });

  it('only cancels older RWX runs on dual/ branches', () => {
    const push = readFileSync(
      new URL('../../.rwx/push.yaml', import.meta.url),
      'utf8',
    );
    const pools = push.split('\nconcurrency-pools:\n')[1]?.split('\n\n')[0];
    expect(pools?.split('\n').map((line) => line.trim())).toEqual([
      '- id: wharfie/wharfie:push-${{ init.branch }}',
      "if: ${{ init.branch =~ '^dual/' }}",
      'capacity: 1',
      'on-overflow: cancel-running',
    ]);
    expect(push.match(/^ +branch: .+$/gmu)).toEqual([
      '        branch: ${{ event.git.branch }}',
      '      branch: cli',
    ]);
  });

  it('runs every non-Jest test:ci check once and retains the full local and release path', () => {
    expect(scripts.lint.split(' && ')).toEqual([
      'npm run lint:js',
      'node scripts/check-layout.js',
    ]);
    const commands = scripts['test:ci'].split(' && ');
    expect(commands).toEqual([
      'npm run lint',
      'npm run typecheck',
      'npm run test:coverage',
      'npm run verify:package',
      'npm run verify:provider-boundary',
      'npm run audit:prod',
    ]);
    expect(
      [...job('test-ci').matchAll(/- run: (npm run .+)$/gmu)].map(
        ([, command]) => command,
      ),
    ).toEqual(
      commands.filter(
        (/** @type {string} */ command) => command !== 'npm run test:coverage',
      ),
    );
    expect(scripts['test:coverage']).toBe(
      'TZ=UTC node ./test/run-jest.js --silent --coverage',
    );
    expect(config.collectCoverageFrom).toEqual([
      'src/**/*.js',
      'quarantine/**/*.js',
    ]);
    expect(config.coverageThreshold).toEqual({
      global: { branches: 70, functions: 80, lines: 75, statements: 75 },
    });
  });

  it('collects two independent shards and only compares an explicitly requested reference', () => {
    const matrix = job('jest');
    const merge = job('coverage');
    const parity =
      "github.event_name == 'workflow_dispatch' || contains(github.event.pull_request.body, '[jest-parity]')";
    expect(matrix).toContain('fail-fast: false');
    expect(matrix).toContain(
      `fromJSON((${parity}) && '["1","2","full"]' || '["1","2"]')`,
    );
    expect(merge).toContain('JEST_PARITY: ${{ ' + parity + ' }}');
    expect(matrix).toContain('SHARD: ${{ matrix.shard }}');
    expect(matrix).toContain(
      'if [[ "$SHARD" != full ]]; then\n            args+=("--shard=$SHARD/2" \'--coverageThreshold={}\')',
    );
    expect(matrix).toContain(
      'npm run test:coverage -- "${args[@]}" --maxWorkers=2',
    );
    expect(matrix).toContain(
      '--coverageDirectory="$RUNNER_TEMP/jest" --coverageReporters=json',
    );
    expect(matrix).toContain('node test/ci-jest.js record "$SHARD"');
    const prefix =
      'wharfie-jest-${{ github.run_id }}-${{ github.run_attempt }}-';
    expect(matrix).toContain(`name: ${prefix}` + '${{ matrix.shard }}');
    expect(matrix).toContain('if-no-files-found: error');
    expect(matrix).toContain('.wharfie/validation-failures/jest-*.json');
    expect(merge).toContain(`pattern: ${prefix}*`);
    expect(merge).toContain('merge-multiple: false');
  });

  it('supersedes only other heads of the same PR, isolating pushes by run', () => {
    expect(workflow).toContain(
      'group: ${{ github.workflow }}-${{ github.event_name }}-${{ github.event.pull_request.number || github.run_id }}',
    );
    expect(workflow).toContain(
      "cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
    );
  });

  const [gate, script] = job('build').split('\n        run: |\n');
  const bindings = [
    ...gate.matchAll(/^ {10}(\w+): \$\{\{ needs\.([\w-]+)\.result \}\}$/gmu),
  ];

  it('always evaluates the aggregate build check for every job', () => {
    expect(gate).toContain(`    needs: [${prerequisites.join(', ')}]\n`);
    expect(gate).toContain('\n    if: ${{ always() }}\n');
    expect(gate).toContain('\n        if: ${{ always() }}\n');
    expect(gate).not.toMatch(/^ {4}name:|continue-on-error:|strategy:/mu);
    expect(bindings.map(([, , name]) => name).sort()).toEqual(
      [...prerequisites].sort(),
    );
  });

  // Exercise the workflow's actual shell with the results bound by its env block.
  function runBuild(target = '', result = 'success') {
    const env = Object.fromEntries(
      bindings.map(([, variable, name]) => [
        variable,
        name === target ? result : 'success',
      ]),
    );
    return spawnSync('/bin/bash', ['-e', '-c', script], { env }).status;
  }

  it('passes build when all prerequisites succeed', () => {
    expect(runBuild()).toBe(0);
  });

  it.each(
    prerequisites.flatMap((name) =>
      ['failure', 'skipped', 'cancelled', ''].map((result) => [name, result]),
    ),
  )('fails build when %s reports "%s"', (name, result) => {
    expect(runBuild(name, result)).toBe(1);
  });
});
