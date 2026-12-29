/* eslint-env jest */

import { readFileSync } from 'node:fs';

/** @param {string} name */
function read(name) {
  return readFileSync(
    new URL(`../../.github/workflows/${name}`, import.meta.url),
    'utf8',
  );
}

const workflow = read('hetzner-contract.yml');
const [header, jobs] = workflow.split('\njobs:\n');
const [job, ...steps] = jobs.split('\n      - ');

/** @param {string} text */
function actions(text) {
  return [...text.matchAll(/uses: (.+)$/gmu)].map(([, action]) => action);
}

describe('scheduled Hetzner contract workflow', () => {
  it('runs only on a daily schedule or manual dispatch', () => {
    const triggers = header.split('\non:\n')[1].split(/\n(?=\S)/u)[0];
    expect(triggers.trimEnd()).toBe(
      "  schedule:\n    - cron: '23 7 * * *'\n  workflow_dispatch:",
    );
  });

  it('runs one read-only job from trusted master on the pinned image', () => {
    expect(jobs.match(/^ {2}\S.*:$/gmu)).toEqual(['  verify:']);
    expect(job).toContain(
      "    if: >-\n      github.repository == 'wharfie/wharfie' &&\n      github.ref == 'refs/heads/master'\n",
    );
    expect(job).toContain('    runs-on: ubuntu-26.04\n');
    expect(job).toMatch(/^ {4}timeout-minutes: [1-9]\d*$/mu);
    expect(job).toContain('    environment: hetzner-contract\n');
    expect(workflow.match(/^ *permissions:\n(?: +.+\n)+/gmu)).toEqual([
      'permissions:\n  contents: read\n',
    ]);
    expect(workflow).not.toContain('continue-on-error');
  });

  it('gives the token to the check step alone', () => {
    const check = steps.at(-1);
    expect(check).toBe(
      [
        'name: decode the live Hetzner catalog with GET requests only',
        '        env:',
        '          HCLOUD_TOKEN: ${{ secrets.HCLOUD_TOKEN }}',
        '        run: npm run verify:hetzner:contract',
        '',
      ].join('\n'),
    );
    expect(workflow.match(/secrets\b|github\.token/gu)).toEqual(['secrets']);
    expect(steps[0]).toContain('persist-credentials: false');
    expect(steps).toContain('run: npm ci --ignore-scripts');
  });

  it('uses only the action commits CI pins', () => {
    const pinned = new Set(actions(read('ci.yml')));
    const used = actions(workflow);
    expect(used).toHaveLength(2);
    for (const action of used) {
      expect(action).toMatch(/@[0-9a-f]{40} # v\d+$/u);
      expect(pinned).toContain(action);
    }
  });
});
