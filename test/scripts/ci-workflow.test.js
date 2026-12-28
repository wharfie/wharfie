/* eslint-env jest */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const workflow = readFileSync(
  new URL('../../.github/workflows/ci.yml', import.meta.url),
  'utf8',
);
const checks = {
  'test-ci': 'npm run test:ci',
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
    'runs %s independently on a clean, pinned Linux checkout',
    (name, command) => {
      const body = job(name);
      expect(body).toContain('runs-on: ubuntu-26.04');
      expect(body).toMatch(/^ {4}timeout-minutes: [1-9]\d*$/mu);
      expect(body).not.toMatch(/(?:needs|if|strategy|continue-on-error):/u);
      const steps = body.split('\n      - ').slice(1);
      expect(steps).toHaveLength(5);
      const [checkout, setup, bootstrap, install, proof] = steps;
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
      expect(proof.trim().split('\n').at(-1)?.trim()).toBe(`run: ${command}`);
      if (name === 'soak-controller') {
        expect(proof).toContain("PYTHONDONTWRITEBYTECODE: '1'");
      }
    },
  );

  const [gate, script] = job('build').split('\n        run: |\n');
  const bindings = [
    ...gate.matchAll(/^ {10}(\w+): \$\{\{ needs\.([\w-]+)\.result \}\}$/gmu),
  ];

  it('always evaluates the aggregate build check for all four jobs', () => {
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
