/*
 * Cutover-only. Offline two-checkout proof for interrupted activation and
 * synthetic controller journals (docs/plans/agent-reorg-checks.md,
 * "Compatibility and final proof matrix"). Not a product command.
 */

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import {
  cleanupCrashChild,
  crashChildFailure,
  killCrashChild,
  spawnCrashChild,
  waitForCrashChildExit,
  waitForCrashChildMessage,
} from '../../test/helpers/real-sigkill-subprocess.js';
import { ACTIVATION_CASES, activationStore } from './deployment-activation.mjs';
import { JOURNAL_APPS, JOURNAL_CASES } from './deployment-journal.mjs';
import { readEffects } from './deployment-host.mjs';
import { DEFAULT_MAP, describeLayout } from './deployment-layout.mjs';
import { differences, readRecords, readTree } from './deployment-observe.mjs';

const CHILD = fileURLToPath(new URL('./deployment-child.mjs', import.meta.url));
// Only bounds a hang. A chain of journal records is slow to validate on a
// loaded host.
const TIMEOUT_MS = 300_000;
const PAIRS = [
  ['baseline', 'baseline'],
  ['candidate', 'candidate'],
  ['baseline', 'candidate'],
  ['candidate', 'baseline'],
];
const USAGE = `Usage: node scripts/cutover/deployment.mjs [options]

  --baseline <dir>   Reference checkout (default: this checkout)
  --candidate <dir>  Moved checkout (default: this checkout)
  --map <file>       Move map for the candidate (default: its ${DEFAULT_MAP})
  --case <name>      Run one case; repeatable
  --jobs <count>     Parallel cases
  --out <file>       Write the JSON receipt here
  --keep             Keep the private roots

Both checkouts need npm ci --offline --ignore-scripts --no-audit --no-fund.`;

/** @typedef {Readonly<{root: string, mapFile: string|null}>} Layout */
/** @typedef {{kind: string, name: string, definition: Record<string, any>}} ProofCase */

/**
 * @param {string} title - Violated condition.
 * @param {any} expected - Control.
 * @param {any} actual - Observation.
 */
function assertSame(title, expected, actual) {
  const found = differences(expected, actual);
  if (found.length)
    throw new Error(
      `${title}:\n    ${found.slice(0, 5).join('\n    ')}${found.length > 5 ? `\n    and ${found.length - 5} more` : ''}`,
    );
}

/** @returns {ProofCase[]} - Every case in both families, by unique name. */
function allCases() {
  const cases = [
    ['activation', ACTIVATION_CASES],
    ['journal', JOURNAL_CASES],
  ].flatMap(([kind, cases]) =>
    Object.entries(cases).map(([name, definition]) => ({
      kind: String(kind),
      name,
      definition,
    })),
  );
  if (new Set(cases.map(({ name }) => name)).size !== cases.length)
    throw new Error('Every case needs its own name and directory.');
  return cases;
}

/**
 * Independent of F-to-H equality: the writer must have stopped where the case
 * says, and an exact retry must have done exactly the remaining work.
 * @param {ProofCase} selected - Case.
 * @param {Record<string, any>} run - Complete observations.
 */
function verifyActivation({ definition }, run) {
  const { releases } = run.interrupted;
  /**
   * @param {any[]} records - Raw rows.
   * @returns {any} - Activation row.
   */
  const row = (records) =>
    records.find(
      ({ value }) => value.record_kind === 'local-application-activation',
    )?.value;
  /**
   * @param {string|null} label - Release.
   * @returns {string|null} - Artifact.
   */
  const artifact = (label) => (label ? releases[label].artifactId : null);
  const { before, after } = definition;
  const interrupted = row(run.interrupted.records);
  const status = run.inspect['status a'];
  if (status.error)
    throw new Error(
      `The reader cannot read the interrupted activation: ${JSON.stringify(status.error)}`,
    );
  assertSame(
    'The interrupted state is not the one under test',
    { ...before, selected: artifact(before.selected) },
    {
      phase: interrupted.phase,
      selected: interrupted.selected_artifact_id,
      unit: status.value.systemd.activeState,
    },
  );

  // Only an ACTIVE selection admits runs, and never under another revision.
  for (const label of ['a', 'b', 'c'])
    assertSame(
      `Run admission for revision ${label}`,
      before.phase === 'ACTIVE' && before.selected === label,
      'value' in run.inspect[`run ${label}`],
    );
  assertSame(
    'Resident start under an unselected revision',
    'LocalApplicationAdmissionClosedError',
    run.inspect['resident c'].error?.name,
  );
  assertSame(
    'Another application saw this activation',
    { activation: { value: null }, health: 'absent' },
    {
      activation: run.inspect['activation cutover-other'],
      health: run.inspect['status other'].value?.health,
    },
  );
  for (const [action, result] of Object.entries(run.refuse.result))
    assertSame(`${action} was refused`, true, 'error' in result);

  const [receipt] = Object.values(run.retry.result);
  const settled = row(run.retry.records);
  /**
   * @param {string} operation - Effect.
   * @returns {number} - Count.
   */
  const count = (operation) =>
    run.retry.effects.filter(
      (/** @type {any} */ effect) => effect.operation === operation,
    ).length;
  assertSame(
    'The exact retry did not finish only the remaining work',
    {
      status: 'fulfilled',
      health: 'healthy',
      outcome: after.outcome,
      active: artifact(after.selected),
      phase: 'ACTIVE',
      selected: artifact(after.selected),
      // It must finish the interrupted transition, not begin another one.
      transition: interrupted.transition_id ?? interrupted.last_transition_id,
      start: after.start,
      stop: after.stop,
    },
    {
      status: receipt.value?.requestStatus,
      health: receipt.value?.health,
      outcome: receipt.value?.outcome,
      active: receipt.value?.activeArtifactId,
      phase: settled.phase,
      selected: settled.selected_artifact_id,
      transition: settled.last_transition_id,
      start: count('start'),
      stop: count('stop'),
    },
  );
  const [again] = Object.values(run.replay.result);
  if (after.replayError) {
    if (!after.replayError.test(again.error?.message))
      throw new Error(`Unexpected replay: ${JSON.stringify(again)}`);
  } else assertSame('The replayed receipt', receipt, again);
  assertSame('The replay repeated a host effect', [], run.replay.effects);
}

/**
 * @param {ProofCase} selected - Case.
 * @param {Record<string, any>} run - Complete observations.
 */
function verifyJournal({ definition }, run) {
  const { before, after } = definition;
  const { value: journal } = run.inspect.journal;
  /**
   * @param {string} name - Observation.
   * @returns {number} - Published records.
   */
  const records = (name) =>
    run[name].tree.filter((/** @type {any} */ entry) =>
      /\/journal-\d{16}\.json$/u.test(entry.path),
    ).length;
  /**
   * @param {string} name - Observation.
   * @returns {number} - Unfinished names.
   */
  const temporaries = (name) =>
    run[name].tree.filter((/** @type {any} */ entry) =>
      entry.path.endsWith('.tmp'),
    ).length;
  assertSame(
    'The interrupted state is not the one under test',
    { ...before, temporaries: before.temporaries ?? 0 },
    {
      phase: journal.phase,
      transition: journal.release.transition?.kind ?? null,
      release: journal.release.current ? run.labels(journal) : null,
      temporaries: temporaries('interrupted'),
    },
  );

  // Status reads the journal of its own app, whatever revision it embeds.
  const status = run.inspect['status a'];
  assertSame(
    'Status under the current revision',
    { exitCode: 0, outputs: 1, journalId: journal.journalId },
    {
      exitCode: status.exitCode,
      outputs: status.output.length,
      journalId: status.output[0]?.journal.journalId,
    },
  );
  for (const label of ['b', 'older'])
    assertSame(
      `Status under revision ${label}`,
      status,
      run.inspect[`status ${label}`],
    );
  const absent = {
    exitCode: 1,
    output: [],
    failures: [
      {
        name: 'Error',
        message:
          'Packaged deployment status requires existing local deployment authority.',
      },
    ],
    reads: { provider: 0, guest: 0 },
  };
  assertSame('Status under the wrong app', absent, run.inspect['status other']);
  assertSame(
    'Status without a root',
    absent,
    run.inspect['status absent root'],
  );
  if (run.foreign)
    assertSame(
      'Status of a misfiled journal',
      {
        exitCode: 1,
        output: [],
        name: 'SingleNodeDeploymentJournalInvalidError',
        reads: absent.reads,
      },
      {
        exitCode: run.foreign['status misfiled'].exitCode,
        output: run.foreign['status misfiled'].output,
        name: run.foreign['status misfiled'].failures[0]?.name,
        reads: run.foreign['status misfiled'].reads,
      },
    );
  for (const [action, result] of Object.entries(run.refuse.result))
    assertSame(
      `${action} was refused`,
      true,
      'error' in result || result.value?.exitCode === 1,
    );

  /**
   * @param {any[]} effects - Remote effects.
   * @returns {string[]} - Readable trace.
   */
  const trace = (effects) =>
    effects.map(({ effect, release }) => `${effect} ${release}`);
  for (const name of ['retry', 'replay']) {
    const [result] = Object.values(run[name].result);
    assertSame(
      `The ${name} succeeded`,
      0,
      result.value?.exitCode ?? (result.error ? 1 : 0),
    );
  }
  assertSame(
    'The exact retry did not finish only the remaining work',
    {
      generations: after.generations,
      effects: after.effects,
      temporaries: after.generations ? 0 : (before.temporaries ?? 0),
      replay: after.replayEffects ?? after.effects,
    },
    {
      generations: records('retry') - records('interrupted'),
      effects: trace(run.retry.effects),
      temporaries: temporaries('retry'),
      replay: trace(run.replay.effects),
    },
  );
}

/**
 * Run one case with one writer and one reader. The root always has the same
 * absolute path, so persisted paths and path-derived identities are compared
 * exactly instead of being normalized.
 * @param {ProofCase} selected - Case.
 * @param {string} directory - Case directory, recreated for this pair.
 * @param {Layout} writer - Checkout that is interrupted.
 * @param {Layout} reader - Checkout that inspects and finishes the work.
 * @param {string} runId - Identity shared by every pair of this proof.
 * @returns {Promise<Record<string, any>>} - Comparable observations.
 */
async function runPair(selected, directory, writer, reader, runId) {
  const { kind, name, definition } = selected;
  const root = path.join(directory, 'root');
  const outside = path.join(directory, 'cwd');
  rmSync(directory, { recursive: true, force: true });
  for (const made of [directory, root, outside])
    mkdirSync(made, { mode: 0o700 });
  const effectsFile = path.join(directory, 'effects.jsonl');
  /**
   * @param {string} role - Step.
   * @param {Layout} layout - Code under test.
   * @returns {any} - Process.
   */
  const spawn = (role, layout) =>
    spawnCrashChild({
      childPath: CHILD,
      options: { kind, name, role, directory, layout, run: runId },
      cwd: outside,
    });
  const observe = async () => ({
    records:
      kind === 'activation'
        ? await readRecords(activationStore(directory), directory)
        : null,
    tree: readTree(root, false),
    strict: readTree(root, true),
    effects: readEffects(effectsFile),
  });

  const owner = spawn('create', writer);
  /** @type {any} */
  let stopped;
  try {
    stopped = await waitForCrashChildMessage(
      owner,
      (message) => message.kind === 'interrupted',
      definition.at,
      TIMEOUT_MS,
    );
    const exit = await killCrashChild(owner);
    assertSame('The writer died', { code: null, signal: 'SIGKILL' }, exit);
  } finally {
    await cleanupCrashChild(owner);
  }
  assertSame('The writer stopped elsewhere', definition.at, stopped.at);
  let last = await observe();
  /** @type {Record<string, any>} */
  const run = {
    interrupted: {
      at: stopped.at,
      releases: stopped.releases,
      records: last.records,
      tree: last.tree,
      effects: last.effects,
    },
  };

  /**
   * @param {string} role - Reader step.
   * @returns {Promise<{result: any, before: any, now: any}>} - Closed step.
   */
  const step = async (role) => {
    const before = last;
    const child = spawn(role, reader);
    try {
      const { result } = await waitForCrashChildMessage(
        child,
        (message) => message.kind === 'done',
        `${role} by ${reader.root}`,
        TIMEOUT_MS,
      );
      const exit = await waitForCrashChildExit(child, TIMEOUT_MS);
      if (exit.code !== 0 || child.stderr)
        throw crashChildFailure(child, `${role} did not close cleanly`);
      last = await observe();
      return { result, before, now: last };
    } finally {
      await cleanupCrashChild(child);
    }
  };

  const inspected = await step('inspect');
  assertSame('Inspection wrote', inspected.before, inspected.now);
  run.inspect = inspected.result;

  if (definition.foreign) {
    const home = path.join(root, 'data/applications', JOURNAL_APPS.app);
    const misfiled = path.join(root, 'misfiled/applications');
    mkdirSync(misfiled, { recursive: true, mode: 0o700 });
    renameSync(home, path.join(misfiled, JOURNAL_APPS.other));
    last = await observe();
    const foreign = await step('foreign');
    assertSame('A misfiled journal was written', foreign.before, foreign.now);
    run.foreign = foreign.result;
    renameSync(path.join(misfiled, JOURNAL_APPS.other), home);
    rmSync(path.join(root, 'misfiled'), { recursive: true });
    last = await observe();
  }

  const refused = await step('refuse');
  assertSame(
    'A refused operation had an effect',
    { effects: refused.before.effects, records: refused.before.records },
    { effects: refused.now.effects, records: refused.now.records },
  );
  // An update stages immutable bytes before it can see the pending change.
  if (kind === 'journal')
    assertSame('A refusal wrote', refused.before.strict, refused.now.strict);
  if (JSON.stringify(refused.result).includes('_OPERATION_BUSY'))
    throw new Error(
      `Another process holds the operation lock: ${JSON.stringify(refused.result)}`,
    );
  run.refuse = { result: refused.result, tree: refused.now.tree };

  for (const role of ['retry', 'replay']) {
    const { result, before, now } = await step(role);
    const [{ error, value }] = /** @type {any[]} */ (Object.values(result));
    if (role === 'retry' && (error || value?.exitCode))
      throw new Error(
        `The exact retry failed: ${JSON.stringify(error ?? value.failures)}`,
      );
    if (role === 'replay')
      assertSame(
        'The replay changed durable state',
        { records: before.records, tree: before.tree },
        { records: now.records, tree: now.tree },
      );
    run[role] = {
      result,
      records: now.records,
      tree: now.tree,
      effects: now.effects.slice(before.effects.length),
    };
  }

  if (kind === 'activation') verifyActivation(selected, run);
  else {
    // The seeds always install release a; a committed update makes it b.
    run.labels = (/** @type {any} */ journal) =>
      journal.release.rollback ? 'b' : 'a';
    verifyJournal(selected, run);
    delete run.labels;
  }
  return run;
}

/**
 * @param {Layout} layout - Checkout.
 * @returns {Record<string, any>} - Identity for the receipt.
 */
function identify(layout) {
  /**
   * @param {string[]} args - Local Git query.
   * @returns {string|null} - Output.
   */
  const git = (args) => {
    try {
      return execFileSync('git', ['-C', layout.root, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      return null;
    }
  };
  const status = git(['status', '--porcelain']);
  return {
    ...layout,
    commit: git(['rev-parse', 'HEAD']),
    tree: git(['rev-parse', 'HEAD^{tree}']),
    dirty: status === null ? null : status !== '',
  };
}

/**
 * @param {{baseline: string, candidate: string, map?: string, cases?: string[], jobs?: number, keep?: boolean, log?: (line: string) => void}} options - Two installed checkouts.
 * @returns {Promise<Record<string, any>>} - Receipt; `ok` is false on any failure.
 */
export async function proveDeployment(options) {
  /** @type {Record<string, Layout>} */
  const layouts = {
    baseline: describeLayout(options.baseline),
    candidate: describeLayout(options.candidate, options.map),
  };
  const known = allCases();
  const names = options.cases?.length
    ? options.cases
    : known.map(({ name }) => name);
  const selected = names.map((name) => {
    const found = known.find((entry) => entry.name === name);
    if (!found)
      throw new Error(
        `Unknown case ${name}. Choose from: ${known.map((entry) => entry.name).join(', ')}.`,
      );
    return found;
  });
  const log = options.log ?? (() => {});
  const work = realpathSync(
    mkdtempSync(path.join(tmpdir(), 'wharfie-cutover-deployment-')),
  );
  const runId = randomBytes(4).toString('hex');
  /** @type {Record<string, any>[]} */
  const cases = [];
  const queue = [...selected];
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      /** @type {Record<string, any>|undefined} */
      let control;
      /** @type {Record<string, any>} */
      const result = { name: next.name, kind: next.kind, pairs: {} };
      for (const [writer, reader] of PAIRS) {
        const pair = `${writer} -> ${reader}`;
        try {
          const run = await runPair(
            next,
            path.join(work, next.name),
            layouts[writer],
            layouts[reader],
            runId,
          );
          if (control) assertSame('Differs from the control', control, run);
          else if (writer === 'baseline' && reader === 'baseline') {
            control = run;
            result.interruptedAt = run.interrupted.at;
            result.retryEffects = run.retry.effects.map(
              (/** @type {any} */ { effect, operation, release }) =>
                [effect, operation, release].filter(Boolean).join(' '),
            );
            result.refusals = Object.fromEntries(
              Object.entries(run.refuse.result).map(
                ([action, { error, value }]) => [
                  action,
                  (error ?? value.failures[0]).message,
                ],
              ),
            );
          }
          if (!control) throw new Error('The baseline control failed.');
          result.pairs[pair] = 'ok';
        } catch (error) {
          result.pairs[pair] =
            error instanceof Error ? error.message : String(error);
        }
      }
      result.ok = Object.values(result.pairs).every((value) => value === 'ok');
      cases.push(result);
      log(`${result.ok ? 'ok  ' : 'FAIL'} ${next.kind} ${next.name}`);
      for (const [pair, value] of Object.entries(result.pairs))
        if (value !== 'ok') log(`  ${pair}: ${value}`);
    }
  };
  try {
    await Promise.all(
      Array.from(
        { length: options.jobs ?? Math.min(8, availableParallelism()) },
        worker,
      ),
    );
  } finally {
    if (!options.keep) rmSync(work, { recursive: true, force: true });
  }
  cases.sort(
    (left, right) => names.indexOf(left.name) - names.indexOf(right.name),
  );
  return {
    schemaVersion: 1,
    kind: 'wharfie.cutover.deployment-proof',
    ok: cases.length === selected.length && cases.every(({ ok }) => ok),
    complete: selected.length === known.length,
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    baseline: identify(layouts.baseline),
    candidate: identify(layouts.candidate),
    doubles: [
      'systemctl and loginctl',
      'the resident runtime observation',
      'provider, SSH, guest and artifact payload ports',
      ...(process.platform === 'linux' ? [] : ['the systemd operation lock']),
    ],
    cases,
    ...(options.keep ? { roots: work } : {}),
  };
}

if (
  process.argv[1] &&
  pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url
) {
  const here = fileURLToPath(new URL('../..', import.meta.url));
  const { values } = parseArgs({
    options: {
      baseline: { type: 'string', default: here },
      candidate: { type: 'string', default: here },
      map: { type: 'string' },
      case: { type: 'string', multiple: true },
      jobs: { type: 'string' },
      out: { type: 'string' },
      keep: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) console.log(USAGE);
  else {
    const jobs = values.jobs === undefined ? undefined : Number(values.jobs);
    if (jobs !== undefined && !(Number.isInteger(jobs) && jobs > 0))
      throw new Error('--jobs must be a positive integer.');
    const receipt = await proveDeployment({
      baseline: values.baseline,
      candidate: values.candidate,
      map: values.map,
      cases: values.case,
      jobs,
      keep: values.keep,
      log: console.log,
    });
    if (values.out)
      writeFileSync(values.out, `${JSON.stringify(receipt, null, 2)}\n`);
    const failed = receipt.cases.filter(
      (/** @type {any} */ entry) => !entry.ok,
    );
    console.log(
      `${receipt.ok ? 'PASS' : 'FAIL'}: ${receipt.cases.length - failed.length}/${receipt.cases.length} cases, ${PAIRS.length} writer/reader pairs each${receipt.complete ? '' : ' (selected cases only)'}`,
    );
    for (const side of ['baseline', 'candidate']) {
      const { root, commit, dirty, mapFile } = receipt[side];
      console.log(
        `${side}: ${root} at ${commit ?? 'no commit'}${dirty ? ' with local changes' : ''}${mapFile ? ` through ${mapFile}` : ''}`,
      );
    }
    if (receipt.roots) console.log(`Private roots: ${receipt.roots}`);
    if (!receipt.ok) process.exitCode = 1;
  }
}
