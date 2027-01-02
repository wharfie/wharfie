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
const prerequisites = [
  ...Object.keys(checks),
  'node-free',
  'rust-runtime',
  'paired-producer',
  'paired-qualification',
];
const unsuccessful = ['failure', 'skipped', 'cancelled', ''];
const attempt = { GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '3' };
const evidenceName = 'wharfie-m1-42.3';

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

  it.each([
    ['node-free', 'python3 -B sdk/rust/tests/git_consumers.py'],
    [
      'rust-runtime',
      'cargo test --locked --workspace --exclude resident-apps --all-features',
    ],
  ])('keeps %s as an unconditional prerequisite', (name, command) => {
    const body = job(name);
    expect(body).not.toMatch(/^ {4}if:|continue-on-error:/mu);
    expect(body).toContain(command);
  });

  const [gate, script] = job('build').split('\n        run: |\n');
  const bindings = [
    ...gate.matchAll(/^ {10}(\w+): \$\{\{ needs\.([\w-]+)\.result \}\}$/gmu),
  ];

  it('always evaluates the aggregate build check for every job', () => {
    expect(gate).toContain(`    needs: [${prerequisites.join(', ')}]\n`);
    expect(gate).toContain('\n    if: ${{ always() }}\n');
    expect(gate).toContain('\n        if: ${{ always() }}\n');
    expect(gate).toContain(
      'PAIRED_ARTIFACT: ${{ needs.paired-producer.outputs.artifact_name }}',
    );
    expect(gate).not.toMatch(/^ {4}name:|continue-on-error:|strategy:/mu);
    expect(bindings.map(([, , name]) => name).sort()).toEqual(
      [...prerequisites].sort(),
    );
  });

  // Exercise the workflow's actual shell with the results bound by its env block.
  function runBuild(target = '', result = 'success', artifact = evidenceName) {
    const env = Object.fromEntries(
      bindings.map(([, variable, name]) => [
        variable,
        name === target ? result : 'success',
      ]),
    );
    return spawnSync('/bin/bash', ['-e', '-c', script], {
      env: { ...env, ...attempt, PAIRED_ARTIFACT: artifact },
    }).status;
  }

  it('passes build when all prerequisites succeed', () => {
    expect(runBuild()).toBe(0);
  });

  it.each(
    prerequisites.flatMap((name) =>
      unsuccessful.map((result) => [name, result]),
    ),
  )('fails build when %s reports "%s"', (name, result) => {
    expect(runBuild(name, result)).toBe(1);
  });

  it.each(['', 'wharfie-m1-42.2', 'wharfie-m1-41.3'])(
    'rejects missing or stale evidence "%s" even on a build-only rerun',
    (name) => {
      expect(runBuild('', 'success', name)).toBe(1);
    },
  );
});

describe('paired M1 qualification', () => {
  const producer = job('paired-producer');
  const qualifier = job('paired-qualification');
  const producing = producer.trimEnd().split('\n      - ').slice(1);
  const verifying = qualifier.trimEnd().split('\n      - ').slice(1);
  const [guard, , prepare, download, unpack, aggregate] = verifying;
  const python = 'python3 -I -B -S conformance/v1/qualification/';

  it('uses the PR inventory on every master PR, push and dispatch', () => {
    expect(workflow.split('\non:\n')[1].split('\n\n')[0]).toBe(
      "  push:\n    branches: ['master']\n  pull_request:\n    branches: ['master']\n  workflow_dispatch:",
    );
    expect(workflow.match(/^ *permissions:\n(?: +.+\n)+/gmu)).toEqual([
      'permissions:\n  contents: read\n',
    ]);
    expect(producer).not.toMatch(/if:|needs:/u);
    expect(qualifier).toContain(
      '    needs: paired-producer\n    if: ${{ always() }}\n',
    );
    expect(guard).toContain('        if: ${{ always() }}\n');
    expect(verifying.slice(1).join('\n')).not.toContain('if:');
    for (const body of [producer, qualifier]) {
      expect(body).not.toMatch(
        /strategy:|continue-on-error:|secrets\b|github\.token|github-token:|environment:|promotion|GITHUB_RUN_(?:ID|ATTEMPT):/u,
      );
    }
  });

  it.each([
    ['paired-producer', producing[0], producing[1]],
    ['paired-qualification', verifying[1], prepare],
  ])('pins and checks the candidate on %s', (name, checkout, verify) => {
    expect(job(name)).toContain('    runs-on: ubuntu-24.04\n');
    expect(job(name)).toContain(
      'CANDIDATE_SHA: ${{ github.event.pull_request.head.sha || github.sha }}',
    );
    expect(checkout).toMatch(/^uses: actions\/checkout@[0-9a-f]{40} # v6\n/u);
    expect(checkout).toContain('ref: ${{ env.CANDIDATE_SHA }}');
    expect(checkout).toContain('persist-credentials: false');
    expect(verify).toContain('test "$(git rev-parse HEAD)" = "$CANDIDATE_SHA"');
    expect(verify).toContain(`test "$(uname -sm)" = 'Linux x86_64'`);
    expect(verify).toContain(
      `test "$(getconf GNU_LIBC_VERSION)" = 'glibc 2.39'`,
    );
  });

  it('provisions the driver, tests the controls and builds once in order', () => {
    expect(producer).toContain('    timeout-minutes: 180\n');
    for (const setting of [
      "RUSTUP_TOOLCHAIN: '1.100.1'",
      'GOTOOLCHAIN: local',
      "CGO_ENABLED: '0'",
      "GOENV: 'off'",
      "GOWORK: 'off'",
    ]) {
      expect(producer).toContain(`      ${setting}\n`);
    }
    const [, verify, tools, setup, npm, install, ...proofs] = producing;
    expect(verify).toContain('test -r /proc/locks');
    expect(verify).toContain('test -r conformance/v1/driver/run.py');
    expect(verify).toContain('db.deserialize(db.serialize())');
    expect(tools).toContain('rustup toolchain install "$RUSTUP_TOOLCHAIN"');
    expect(tools).toContain('clang-18 lld-18');
    expect(setup).toMatch(/^uses: actions\/setup-node@[0-9a-f]{40} # v6\n/u);
    expect(setup).toContain("node-version-file: '.nvmrc'");
    expect(setup).toContain('package-manager-cache: false');
    expect(npm).toContain('working-directory: ${{ runner.temp }}');
    expect(npm).toContain('npm install --global --ignore-scripts');
    expect(npm).toContain(
      "require('${GITHUB_WORKSPACE}/package.json').packageManager",
    );
    expect(install).toContain('npm ci --no-audit --no-fund');
    expect(install).toContain("import 'lmdb'");
    expect(proofs.slice(0, -3)).toEqual(
      ['build_verify', 'ready', 'subjects', 'receipts', 'paired'].map(
        (name) => `run: ${python}test_${name}.py -v`,
      ),
    );
    const [build, produce] = proofs.slice(-3);
    expect(build.split('        run: |\n')[1].split('\n')).toEqual([
      '          [[ ! -e "$RUNNER_TEMP/paired" && ! -L "$RUNNER_TEMP/paired" ]]',
      '          [[ ! -e "$RUNNER_TEMP/m1-evidence" && ! -L "$RUNNER_TEMP/m1-evidence" ]]',
      '          bash conformance/v1/qualification/build.sh "$RUNNER_TEMP/paired"',
    ]);
    expect(produce.split('\n').slice(1)).toEqual([
      '        id: produce',
      `        run: ${python}paired.py produce pr "$RUNNER_TEMP/paired" "$RUNNER_TEMP/m1-evidence"`,
    ]);
  });

  it('passes the immutable upload and independent manifest pin to the verifier', () => {
    const [upload] = producing.slice(-1);
    expect(producer).toContain(
      'EVIDENCE_NAME: wharfie-m1-${{ github.run_id }}.${{ github.run_attempt }}',
    );
    expect(upload).toContain('id: upload\n');
    expect(upload).toMatch(
      /uses: actions\/upload-artifact@[0-9a-f]{40} # v6\n/u,
    );
    expect(upload.split('        with:\n')[1].split('\n')).toEqual([
      '          name: ${{ env.EVIDENCE_NAME }}',
      '          path: ${{ runner.temp }}/m1-evidence/',
      '          if-no-files-found: error',
      '          overwrite: false',
      '          retention-days: 7',
    ]);
    for (const [key, source] of [
      ['manifest_sha256', 'steps.produce.outputs.manifest_sha256'],
      ['artifact_name', 'env.EVIDENCE_NAME'],
      ['artifact_id', 'steps.upload.outputs.artifact-id'],
      ['artifact_digest', 'steps.upload.outputs.artifact-digest'],
    ]) {
      expect(producer).toContain(`      ${key}: \${{ ${source} }}\n`);
      expect(qualifier).toContain(
        `${key.toUpperCase()}: \${{ needs.paired-producer.outputs.${key} }}\n`,
      );
    }
    expect(guard).toContain(
      'PRODUCER_RESULT: ${{ needs.paired-producer.result }}',
    );
  });

  it('downloads by one ID and verifies the ZIP before reading the flat evidence', () => {
    expect(verifying).toHaveLength(6);
    expect(prepare).toContain('mkdir -m 700 -- "$RUNNER_TEMP/download"');
    expect(download).toMatch(
      /^uses: actions\/download-artifact@[0-9a-f]{40} # v8\n/u,
    );
    expect(download.split('        with:\n')[1].split('\n')).toEqual([
      '          artifact-ids: ${{ needs.paired-producer.outputs.artifact_id }}',
      '          path: ${{ runner.temp }}/download',
      '          digest-mismatch: error',
      '          skip-decompress: true',
    ]);
    expect(unpack).toContain('archive, = target.iterdir()');
    expect(unpack).toContain(
      'hashlib.file_digest(raw, "sha256").hexdigest() != os.environ["ARTIFACT_DIGEST"]',
    );
    expect(unpack).toContain(
      're.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", item.orig_filename)',
    );
    expect(unpack).toContain('stat.S_ISLNK(item.external_attr >> 16)');
    expect(unpack).toContain(
      'item.file_size <= expected.pop(item.filename, 0)',
    );
    expect(unpack).toContain('raise SystemExit("Missing evidence files")');
    expect(unpack).toContain('(target / item.filename).open("xb")');
    expect(aggregate.split('\n').slice(1)).toEqual([
      `        run: ${python}paired.py aggregate pr "$RUNNER_TEMP/download" "$MANIFEST_SHA256"`,
    ]);
  });

  // Run the actual first step without checking out code or fetching artifacts.
  function runGuard(key = '', value = '') {
    const script = guard.split('\n        run: |\n')[1];
    const env = {
      ...attempt,
      PRODUCER_RESULT: 'success',
      ARTIFACT_NAME: evidenceName,
      ARTIFACT_ID: '12345678901',
      ARTIFACT_DIGEST: 'a'.repeat(64),
      MANIFEST_SHA256: 'b'.repeat(64),
    };
    return spawnSync('/bin/bash', ['-e', '-o', 'pipefail', '-c', script], {
      env: key ? { ...env, [key]: value } : env,
    }).status;
  }

  it('accepts a successful producer from this attempt', () => {
    expect(runGuard()).toBe(0);
  });

  const badIds = ['', '0', '01', '1,2', '1x', '9007199254740992'];
  const badPins = [
    '',
    'a'.repeat(63),
    'a'.repeat(65),
    'A'.repeat(64),
    'z'.repeat(64),
  ];
  it.each([
    ...unsuccessful.map((result) => ['PRODUCER_RESULT', result]),
    ['GITHUB_RUN_ID', ''],
    ['GITHUB_RUN_ATTEMPT', ''],
    ['ARTIFACT_NAME', ''],
    ['ARTIFACT_NAME', 'wharfie-m1-42.2'],
    ['ARTIFACT_NAME', 'wharfie-m1-41.3'],
    ...badIds.map((id) => ['ARTIFACT_ID', id]),
    ...['ARTIFACT_DIGEST', 'MANIFEST_SHA256'].flatMap((key) =>
      badPins.map((value) => [key, value]),
    ),
  ])('rejects %s="%s" before download', (key, value) => {
    expect(runGuard(key, value)).toBe(1);
  });
});
