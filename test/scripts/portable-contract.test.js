// Integrity checks on reviewed data only. No production codec or runtime.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';

const root = new URL('../../conformance/v1/', import.meta.url);
/** @param {string} name */
const read = (name) => readFileSync(new URL(name, root), 'utf8');
/** @param {string} name */
const json = (name) => JSON.parse(read(name));
/** @param {string} name */
const schema = (name) => new Ajv2020().compile(json(`${name}.schema.json`));
/** @param {string} text */
const hash = (text) => createHash('sha256').update(text).digest();

const descriptor = json('descriptor.json');
const fixture = json('timer-replay-01.json');
const registry = json('profiles.json');
const profile = registry.profiles['m1.timer.v1'];
const matrix = json('trials.json');
const { probes, sequences, cuts } = json('schedules.json');
const { vectors, separatorHex } = json('vectors/ids.json');

/** @param {string} list */
const words = (list) => list.trim().split(/\s+/u);

// Keep review expectations separate from the registry under test. The
// columns are shared trials, then instrumentation-only trials.
const timer = ['before after', 'due-minus-one due due-plus-one'];
const required = {
  'descriptor-01': [
    `valid stale-pin changed-handler matched-malformed descriptor-version
     operator-version process-version protocol-version
     workloads profile replace-capability extra-capability invalid-profile
     duplicate-capability unsorted-activities reordered-capabilities
     missing-capability profile-and-workloads capability-and-duplicate-step
     mapper-role prefix missing-digest duplicate-step zero-delay self-selector
     forward-selector unknown-activity steps-63 steps-64 steps-65`,
  ],
  'identity-01': [
    '',
    `fixed-vectors engine source loader dependencies runtime delay signing
     swapped-domain sibling-step stale-generation`,
  ],
  'codec-01': [
    `order escapes bom duplicate exponent high-surrogate low-surrogate
     negative-zero non-bmp-duplicate overflow rounded trailing underflow
     unsafe utf8 authored-63 authored-64 authored-65`,
    'document-127 document-128 document-129',
  ],
  'root-01': [
    `missing first-use-race other-engine legacy-node legacy-cargo other-app
     other-revision other-schema ambiguous partial-marker`,
    'before-publication after-publication',
  ],
  'cli-01': ['passthrough'],
  'usage-01': [
    `flag-order duplicate-name duplicate-json duplicate-slots name-alias
     unknown-flag missing-separator padded-epoch`,
  ],
  'mapper-01': [
    `zero multiple empty relative path-4095 path-4096 path-4097
     invalid-utf8 timeout`,
  ],
  'settings-01': [
    'worker-missing worker-relative takeover-missing takeover-relative',
  ],
  'wire-01': [
    `split regular-file backpressure failed protocol-failed zero-length oversize
     short-header short-body bad-value extra-key wrong-version wrong-attempt
     effect sequence-gap two-terminals trailing-byte bad-exit helper
     mapper-malformed mapper-trailing mapper-exit`,
  ],
  'consent-01': [
    `missing-omit missing-double missing-value missing-abbreviate
     missing-after-separator present-omit present-double present-value
     present-abbreviate present-after-separator confirmed-missing
     confirmed-cleanup redaction`,
    `missing-output changed-output missing-protocol changed-protocol
     missing-exit changed-exit`,
  ],
  'admission-01': ['same-race conflict-race', 'before-commit after-commit'],
  'drain-01': ['interrupted'],
  'timer-replay-01': timer,
  'timer-consumed-01': ['', 'before-fire after-fire'],
  'stale-owner-01': [
    '',
    `takeover-first fire-first delayed-reporter stale-attempt stale-generation
     stale-fence`,
  ],
  'pre-start-01': ['', 'prepare substitution claimed'],
  'lost-start-01': ['after-entry', 'before-release before-delivery mid-header'],
  'evidence-pair-01': ['', 'matching-proof foreign-proof fence-proof'],
  'guard-01': [
    'owner-finish owner-stuck live-watchdog',
    'owner-exit-unconfirmed live-exit-unconfirmed',
  ],
  'observation-01': [
    '',
    `orphan-attempt duplicate-receipt extra-work missing-start changed-start
     changed-settlement`,
  ],
};

describe('portable contract data', () => {
  it('keeps the descriptor closed at every behavior boundary', () => {
    const valid = schema('descriptor');
    const { contract, payloads } = descriptor;
    expect(valid(descriptor)).toBe(true);
    expect(valid({ ...descriptor, engine: 'blood' })).toBe(true);
    for (const extra of [
      { workloads: {} },
      { operatorVersion: 2 },
      { processVersion: 2 },
      { protocolVersion: 2 },
      { roles: { ...contract.roles, mapper: 'engine' } },
      { profile: 'local.v1' },
      { capabilities: ['linear', 'signals', 'unsafe-activity'] },
      { capabilities: [...contract.capabilities, 'signals'] },
      { capabilities: ['timer', 'linear', 'unsafe-activity'] },
      { capabilities: ['linear', 'unsafe-activity'] },
      { workflows: { check: { steps: [] } } },
    ]) {
      expect(
        valid({ ...descriptor, contract: { ...contract, ...extra } }),
      ).toBe(false);
    }
    expect(valid({ ...descriptor, engine: 'node' })).toBe(false);
    expect(valid({ ...descriptor, descriptorVersion: 2 })).toBe(false);
    expect(valid({ ...descriptor, payloads: { ...payloads, extra: {} } })).toBe(
      false,
    );
  });

  it('rejects extra private fields on receipts and foreign frame shapes', () => {
    const operator = schema('operator');
    const processFrame = schema('process');
    const scope = {
      appId: descriptor.contract.appId,
      revisionId: vectors[0].id,
      runId: vectors[2].id,
    };
    const start = {
      schemaVersion: 1,
      kind: 'wharfie.portable.start',
      scope,
      name: fixture.name,
      workflowId: fixture.workflowId,
      replayed: false,
      current: {
        status: 'READY',
        runStatus: 'RUNNING',
        invocationStatus: 'RUNNABLE',
        stepId: 'capture',
        stepIndex: 0,
      },
    };
    expect(operator(start)).toBe(true);
    const current = {
      ...start.current,
      status: 'UNCERTAIN',
      runStatus: 'BLOCKED',
      invocationStatus: 'UNCERTAIN',
    };
    expect(operator({ ...start, replayed: true, current })).toBe(true);
    const inspect = {
      schemaVersion: 1,
      kind: 'wharfie.portable.inspect',
      scope,
      current: {
        ...start.current,
        status: 'STARTED',
        invocationStatus: 'RUNNING',
      },
      authority: { state: 'DRAINING', epoch: 2 },
      timer: null,
    };
    expect(operator(inspect)).toBe(true);
    for (const sessionDigest of [null, 'a'.repeat(64)]) {
      const authority = { ...inspect.authority, sessionDigest };
      expect(operator({ ...inspect, authority })).toBe(false);
    }
    expect(operator({ ...inspect, startDigest: 'private' })).toBe(false);
    expect(operator({ ...start, fence: 'private' })).toBe(false);
    expect(operator({ ...start, scope: { ...scope, input: {} } })).toBe(false);
    const reply = {
      protocol: 'wharfie.activity',
      protocolVersion: 1,
      type: 'completed',
      sequence: 1,
      attemptId: vectors[5].id,
      result: null,
    };
    expect(processFrame({ processVersion: 1, input: null })).toBe(true);
    expect(processFrame(reply)).toBe(true);
    expect(processFrame({ ...reply, sequence: 0 })).toBe(false);
    expect(processFrame({ ...reply, type: 'effect-request' })).toBe(false);
    expect(processFrame({ ...reply, caller: {} })).toBe(false);
    expect(processFrame({ ...reply, attemptId: vectors[2].id })).toBe(false);
  });

  it('binds every fixed answer to the exact independent bytes and links', () => {
    const lines = read('vectors/canonical.raw').split('\n');
    expect(lines.pop()).toBe('');
    const expected = [
      ['revision', 'portable-revision:v1', 'wrv1'],
      ['plan', 'workflow-plan:v1', 'wfp'],
      ['run', 'workflow-run:v1', 'wfr'],
      ['capture-continuation', 'workflow-continuation:v1', 'wfc'],
      ['capture-invocation', 'workflow-invocation:v1', 'wfi'],
      ['capture-attempt', 'execution-ledger-attempt:v10', 'wla'],
      ['wait-continuation', 'workflow-continuation:v1', 'wfc'],
      ['timer', 'workflow-timer:v1', 'wft'],
      ['verify-continuation', 'workflow-continuation:v1', 'wfc'],
      ['verify-invocation', 'workflow-invocation:v1', 'wfi'],
      ['verify-attempt', 'execution-ledger-attempt:v10', 'wla'],
      ['codec', 'codec-vector:v1', 'wcv'],
      ['escapes', 'codec-vector:v1', 'wcv'],
    ];
    expect(lines).toHaveLength(expected.length);
    expect(vectors).toHaveLength(lines.length);
    expect(separatorHex).toBe('00');
    const ids = new Set();
    for (const [i, line] of lines.entries()) {
      const [name, suffix, prefix] = expected[i];
      const domain = `wharfie:${suffix}`;
      const bytes = hash(`${domain}\0${line}`);
      expect(vectors[i]).toEqual({
        name,
        domain,
        sha256: bytes.toString('hex'),
        id: `${prefix}_${bytes.toString('base64url')}`,
      });
      ids.add(vectors[i].id);
    }
    expect(ids.size).toBe(expected.length);
    const values = lines.map((line) => JSON.parse(line));
    const { contract, descriptorVersion, engine, inputs } = descriptor;
    expect(values[0]).toEqual({
      contract,
      descriptorVersion,
      engine,
      inputs,
      kind: 'portableRevision',
      schemaVersion: 1,
    });
    const { appId, workflows } = contract;
    const { workflowId } = fixture;
    const definition = workflows[workflowId];
    expect(values[1]).toEqual({
      appId,
      definition,
      kind: 'workflowPlan',
      revisionId: vectors[0].id,
      schemaVersion: 1,
      workflowId,
    });
    expect(values[2]).toEqual({ appId, idempotencyKey: fixture.name });
    const runId = vectors[2].id;
    for (const [i, stepIndex] of [
      [3, 0],
      [6, 1],
      [7, 1],
      [8, 2],
    ]) {
      expect(values[i]).toEqual({
        planId: vectors[1].id,
        runId,
        stepIndex,
        stepId: definition.steps[stepIndex].id,
      });
    }
    for (const i of [4, 9]) {
      const { stepId, stepIndex } = values[i - 1];
      expect(values[i]).toEqual({
        activityId: definition.steps[stepIndex].activity,
        continuationId: vectors[i - 1].id,
        runId,
        stepId,
        stepIndex,
      });
      expect(values[i + 1]).toEqual({
        generation: 1,
        invocationId: vectors[i].id,
        runId,
      });
    }
    expect(values[11]).toEqual(json('vectors/order.raw'));
    expect(values[12]).toEqual(json('vectors/escapes.raw'));
    expect(Buffer.from(lines[12]).toString('hex')).toBe(
      '225c75303030305c625c745c6e5c665c725c75303031665c225c5ce280a822',
    );
  });

  it('preserves malformed bytes without a text decoder or parser', () => {
    const dir = new URL('vectors/reject/', root);
    const expected = {
      bom: '\uFEFFnull',
      duplicate: '{"2":1,"\\u0032":2}',
      exponent: '1e20',
      'high-surrogate': '"\\ud800"',
      'low-surrogate': '{"\\udfff":0}',
      'negative-zero': '-0',
      'non-bmp-duplicate': '{"𐀀":0,"\\ud800\\udc00":1}',
      overflow: '1e309',
      rounded: '0.10000000000000001',
      trailing: '{}[]',
      underflow: '1e-400',
      unsafe: '9007199254740992',
      utf8: Buffer.from('22c32822', 'hex'),
    };
    const files = Object.keys(expected).map((key) => `${key}.raw`);
    expect(readdirSync(dir, 'utf8').sort()).toEqual(files.sort());
    for (const [key, value] of Object.entries(expected)) {
      const bytes = typeof value === 'string' ? Buffer.from(value) : value;
      expect(readFileSync(new URL(`${key}.raw`, dir))).toEqual(
        Buffer.concat([bytes, Buffer.from('\n')]),
      );
    }
  });

  it('checks both LF fingerprints and the declared wait independently', () => {
    expect(descriptor.contract.workflows.check.steps[1].delayMs).toBe(
      fixture.delayMs,
    );
    for (const [key, text] of [
      ['A', 'alpha\n'],
      ['B', 'bravo\n'],
    ]) {
      expect(fixture.files[key]).toEqual({
        utf8: text,
        bytes: Buffer.byteLength(text),
        sha256: hash(text).toString('hex'),
      });
    }
  });

  it('requires both builds and every named trial exactly once', () => {
    expect(registry.engines).toEqual(['rust', 'blood']);
    expect(profile.target).toBe('linux-glibc-x64');
    expect(profile.trialMatrix).toBe('trials.json');
    expect(profile.schedules).toBe('schedules.json');
    expect(matrix.builds).toEqual(['instrumented', 'release']);
    expect(matrix.seeds).toEqual([1]);
    expect(profile.required).toEqual(Object.keys(required));
    expect(profile.promotion).toEqual(['timer-replay-60']);
    const all = { ...required, 'timer-replay-60': timer };
    expect(Object.keys(matrix.cases).sort()).toEqual(Object.keys(all).sort());
    for (const [id, [both, instrumented]] of Object.entries(all)) {
      const row = matrix.cases[id];
      expect(row).toEqual({
        ...(both && { both: words(both) }),
        ...(instrumented && { instrumented: words(instrumented) }),
      });
      const trials = [...(row.both ?? []), ...(row.instrumented ?? [])];
      expect(trials.length).toBeGreaterThan(0);
      expect(new Set(trials).size).toBe(trials.length);
    }
    expect(fixture.trials).toEqual(words(timer.join(' ')));
    expect(fixture.timing).toEqual({
      before: { clock: 'real', takeover: '<D' },
      after: { clock: 'real', takeover: '>D' },
      'due-minus-one': { clock: 'controlled', passesFromDueMs: [-1, 0] },
      due: { clock: 'controlled', passesFromDueMs: [0] },
      'due-plus-one': { clock: 'controlled', passesFromDueMs: [1] },
    });
    expect(matrix.controls).toEqual({
      'valid-orderings': words(`before-separate before-combined
        after-separate after-combined verifier dispatch-before dispatch-after`),
      'duplicate-entry': ['entry-bijection'],
      'reset-timer': ['original-due'],
      'forged-replay': ['creation-replay'],
      'same-wrong-answer': ['fingerprint-b'],
      'accept-all': ['evidence-foreign'],
      'reject-all': ['evidence-match'],
      'attempt-id-only': ['evidence-fence'],
      'leaked-fence': ['redaction'],
      'swapped-history': ['history-order'],
      'projection-drift': ['projection'],
      'session-drift': ['authority-session'],
      'reset-dispatch': ['original-dispatch'],
    });
    expect(profile.judgeControls).toEqual(Object.keys(matrix.controls));
    /** @param {string[]} cases */
    function count(cases) {
      let release = 0;
      let instrumented = 0;
      for (const id of cases) {
        const row = matrix.cases[id];
        release += row.both?.length ?? 0;
        instrumented += row.instrumented?.length ?? 0;
      }
      return {
        cases: cases.length,
        release,
        instrumented: release + instrumented,
      };
    }
    expect(matrix.counts).toEqual({
      required: count(profile.required),
      withPromotion: count([...profile.required, ...profile.promotion]),
      controls: Object.values(matrix.controls).flat().length,
    });
    expect(matrix.counts).toEqual({
      required: { cases: 20, release: 124, instrumented: 176 },
      withPromotion: { cases: 21, release: 126, instrumented: 181 },
      controls: 19,
    });
  });

  it('pins the private authority witness and its refusal control', () => {
    expect(fixture.authority).toEqual({
      public: ['state', 'epoch'],
      committed: ['state', 'epoch', 'sessionDigest'],
      sessionDigest: {
        algorithm: 'sha256',
        encoding: 'lowercase-hex',
        present: ['ACTIVE', 'DRAINING'],
        null: ['IDLE'],
        rotate: ['worker', 'takeover'],
      },
    });
    const observation = read('observations.md');
    expect(observation).toContain('authority {state,epoch,sessionDigest?}');
    expect(observation).toMatch(
      /^\| `session-drift` .* `authority-session` \|$/mu,
    );
  });

  it('distinguishes a fresh restart delay even inside the watchdog', () => {
    const { dispatch, delayMs, watchdogMs } = fixture;
    expect(dispatch).toEqual({
      firstEligible: 'fire',
      real: {
        from: 'before-takeover-invocation',
        to: 'verify-exec',
        before: { invokeAtOrAfter: 'S+L/2', ackBy: 'D-L/4' },
        after: { invokeAfter: 'D' },
        earliest: 'D',
        elapsed: '<L',
      },
      controls: {
        offsetsFromS: ['invoke', 'ack', 'fire', 'start', 'exec'],
        'dispatch-before': [1100, 1250, 2020, 2040, 2100],
        'dispatch-after': [2500, 2650, 2670, 2690, 2750],
        'reset-dispatch': { fire: 'ack+L', assertion: 'original-dispatch' },
      },
    });
    // Offset zero is S. Both traces keep D = S + L, even after mutation.
    const due = delayMs;
    for (const id of ['dispatch-before', 'dispatch-after']) {
      const [invoke, ack, fire, start, exec] = dispatch.controls[id];
      expect(matrix.controls['valid-orderings']).toContain(id);
      expect(ack).toBeGreaterThanOrEqual(invoke);
      if (id === 'dispatch-before') {
        expect(invoke).toBeGreaterThanOrEqual(delayMs / 2);
        expect(ack).toBeLessThanOrEqual(due - delayMs / 4);
      } else {
        expect(invoke).toBeGreaterThan(due);
      }
      expect(fire).toBeGreaterThanOrEqual(Math.max(due, ack));
      expect(start).toBeGreaterThanOrEqual(fire);
      expect(exec).toBeGreaterThanOrEqual(start);
      expect(exec - invoke).toBeLessThan(delayMs);
      const resetExec = ack + delayMs + (exec - fire);
      expect(resetExec - invoke).toBeGreaterThanOrEqual(delayMs);
      expect(resetExec - Math.max(invoke, due)).toBeLessThan(watchdogMs);
    }
    expect(matrix.controls['reset-dispatch']).toEqual([
      dispatch.controls['reset-dispatch'].assertion,
    ]);
  });

  it('maps ordered declarations and exact operator argv to refusals', () => {
    expect(probes['descriptor-01']).toEqual({
      contract: {
        'unsorted-activities': { activities: ['verify', 'capture'] },
        'reordered-capabilities': {
          capabilities: ['timer', 'linear', 'unsafe-activity'],
        },
        'missing-capability': { capabilities: ['linear', 'unsafe-activity'] },
      },
      actions: words('fresh pin-mutant inspect check-unchanged'),
      refusal: 'DESCRIPTOR',
    });
    const usage = probes['usage-01'];
    expect(usage).toEqual({
      argv: {
        'flag-order': words('wharfie inspect --json --name N'),
        'duplicate-name': words('wharfie inspect --name N --name N --json'),
        'duplicate-json': words('wharfie inspect --name N --json --json'),
        'duplicate-slots': words('wharfie worker --slots 1 --slots 1 --json'),
        'name-alias': words('wharfie inspect -n N --json'),
        'unknown-flag': words('wharfie worker --slots 1 --other --json'),
        'missing-separator': words('wharfie start check --name N --json P'),
        'padded-epoch': words('wharfie drain --epoch 01 --json'),
      },
      actions: words('fresh invoke check-unchanged'),
      refusal: 'USAGE',
    });
    expect(Object.keys(usage.argv)).toEqual(matrix.cases['usage-01'].both);
  });

  it('separates missing, empty, raw and byte-bounded mapper suffixes', () => {
    const mapper = probes['mapper-01'];
    expect(mapper).toEqual({
      suffix: {
        zero: [],
        multiple: ['P', 'Q'],
        empty: [''],
        relative: ['relative'],
        'path-4095': ['path:4095'],
        'path-4096': ['path:4096'],
        'path-4097': ['path:4097'],
        'invalid-utf8': ['hex:2fc328'],
        timeout: ['P'],
      },
      timeoutMs: 5000,
      accept: ['path-4095', 'path-4096'],
      acceptActions: words('fresh invoke inspect-ready'),
      refuseActions: words('fresh invoke check-unchanged'),
      refusal: 'MAPPER',
    });
    expect(Object.keys(mapper.suffix)).toEqual(matrix.cases['mapper-01'].both);
    for (const size of [4095, 4096, 4097]) {
      const path = `/${'x'.repeat(size - 3)}é`;
      expect(Buffer.byteLength(path)).toBe(size);
      expect(path.length).toBeLessThanOrEqual(4096);
    }
  });

  it('requires direct and through-engine success for every wire endpoint', () => {
    expect(probes['wire-01']).toEqual({
      directStdout: {
        split: 'pipe',
        'regular-file': 'regular-file',
        backpressure: 'saturated-pipe',
      },
      engineStdout: 'selected',
      headerChunks: [1, 3],
      minBodyChunks: 2,
      pressureBodyBytes: 1048576,
      actions: words(`direct-handler fresh write-A start worker wait-committed
        replace-B inspect-completed output drain inspect-idle`),
    });
  });

  it('pins public actions, entry counts and committed prefixes', () => {
    expect(fixture).toMatchObject({
      case: 'timer-replay-01',
      profile: 'm1.timer.v1',
      name: 'check',
      workflowId: 'check',
      delayMs: 2000,
      promotionDelayMs: 60000,
      watchdogMs: 10000,
      actions: words(`
        fresh inspect-missing invalid-mapper write-A start-discard start-replay
        conflict worker wait-committed kill-reap replace-B inspect-wait
        wrong-epoch reinspect-wait owner-active reinspect-owner takeover
        await-terminal output drain inspect-idle delete start-replay
        inspect-final output conflict`),
      history: words(`
        ADMITTED CLAIMED STARTED COMPLETED TIMER_FIRED
        CLAIMED STARTED COMPLETED`),
      entries: ['capture', 'verify'],
      negative: {
        case: 'lost-start-01',
        name: 'lost-start',
        actions: words(`
          fresh write-A start hold-entry worker await-entry kill-reap
          kill-group confirm-exit inspect-abandoned takeover inspect-blocked
          remove-gate drain worker start-replay watch-no-retry drain
          inspect-blocked output`),
        history: words('ADMITTED CLAIMED STARTED ABANDONED'),
        entries: ['capture'],
      },
    });
  });

  it('requires complete cut schedules and checks the critical ordering', () => {
    const groups = words(`
      root-01 admission-01 drain-01 timer-consumed-01 stale-owner-01
      pre-start-01 lost-start-01 guard-01`);
    expect(Object.keys(cuts)).toEqual(groups);
    /**
     * @param {string[]} actions
     * @param {string[]} [stack]
     * @returns {string[]}
     */
    function expand(actions, stack = []) {
      expect(actions.length).toBeGreaterThan(0);
      return actions.flatMap((action) => {
        if (!action.startsWith('@')) return [action];
        const name = action.slice(1);
        expect(stack).not.toContain(name);
        return expand(sequences[name], [...stack, name]);
      });
    }
    for (const id of groups) {
      const { both = [], instrumented = [] } = matrix.cases[id];
      const trials =
        id === 'root-01' ? instrumented : [...both, ...instrumented];
      const scheduled = words(trials.join(' ')).filter(
        (trial) => trial !== 'after-entry',
      );
      expect(Object.keys(cuts[id]).sort()).toEqual(scheduled.sort());
      for (const trial of scheduled) {
        const actions = expand(cuts[id][trial]);
        expect(actions[0]).toBe('fresh');
        expect(actions.length).toBeGreaterThan(2);
      }
    }
    const ready = 'fresh write-A start';
    const held = `${ready} hold-entry worker await-entry`;
    const helper = `${ready} hold-entry spawn-helper worker helper-ack`;
    const waiting = `${ready} worker wait-committed replace-B`;
    const interrupted = 'kill-reap kill-group confirm-exit';
    const recover = 'inspect-abandoned takeover inspect-blocked';
    const blocked = 'watch-no-retry drain inspect-blocked output';
    for (const trial of ['before-publication', 'after-publication']) {
      expect(expand(cuts['root-01'][trial])).toEqual(
        words(`fresh start-to-cut kill-submitter inspect-missing
          start inspect-ready`),
      );
    }
    const admission = cuts['admission-01'];
    expect(expand(admission['before-commit'])).toEqual(
      words(`fresh start-to-cut kill-submitter inspect-missing
        start-Q replay-Q conflict-P inspect-ready`),
    );
    expect(expand(admission['after-commit'])).toEqual(
      words(`fresh start-to-cut kill-submitter inspect-ready
        start-replay conflict inspect-ready`),
    );
    expect(expand(admission['same-race'])).toEqual(
      words('fresh race-P-P inspect-ready'),
    );
    expect(expand(admission['conflict-race'])).toEqual(
      words('fresh race-P-Q inspect-ready'),
    );
    expect(expand(cuts['drain-01'].interrupted)).toEqual(
      words(`${held} request-drain inspect-draining kill-drainer ${interrupted}
        inspect-draining wrong-epoch inspect-draining owner-active
        inspect-draining takeover inspect-blocked remove-gate ${blocked}`),
    );
    const consumed = cuts['timer-consumed-01'];
    expect(expand(consumed['before-fire'])).toEqual(
      words(`${waiting} set-due before-fire kill-reap inspect-wait
        takeover await-terminal output drain`),
    );
    expect(expand(consumed['after-fire'])).toEqual(
      words(`${waiting} set-due after-fire kill-reap inspect-fired
        takeover check-fired-prefix output drain`),
    );
    const stale = cuts['stale-owner-01'];
    expect(expand(stale['takeover-first'])).toEqual(
      words(`${waiting} set-due
        pause-before-writer takeover ack-winner resume-loser stale-exit
        await-terminal output drain`),
    );
    expect(expand(stale['fire-first'])).toEqual(
      words(`${waiting} pause-takeover
        set-due after-fire ack-winner resume-takeover ack-takeover resume-old
        stale-exit check-fired-prefix output drain`),
    );
    expect(expand(stale['delayed-reporter'])).toEqual(
      words(`${held} takeover ack-winner inspect-blocked remove-gate
        confirm-finish stale-exit ${blocked}`),
    );
    for (const trial of ['stale-attempt', 'stale-generation', 'stale-fence']) {
      expect(expand(stale[trial])).toEqual(
        words(`${held} remove-gate pause-reporter submit-stale inspect-started
          resume-reporter wait-committed drain`),
      );
    }
    const pre = cuts['pre-start-01'];
    expect(expand(pre.prepare)).toEqual(
      words(`${ready} worker fail-prepare io-exit inspect-ready`),
    );
    expect(expand(pre.substitution)).toEqual(
      words(`${ready} worker substitute-handler integrity-exit
        restore-handler inspect-ready`),
    );
    expect(expand(pre.claimed)).toEqual(
      words(`${ready} worker after-claim kill-reap inspect-claimed
        takeover check-requeue wait-committed drain`),
    );
    const lost = cuts['lost-start-01'];
    expect(expand(lost['before-release'])).toEqual(
      words(`${ready} worker before-release kill-reap confirm-exit
        ${recover} ${blocked}`),
    );
    for (const trial of ['before-delivery', 'mid-header']) {
      expect(expand(lost[trial])).toEqual(
        words(`${ready} worker ${trial} ${interrupted} ${recover} ${blocked}`),
      );
    }
    const guard = cuts['guard-01'];
    expect(expand(guard['owner-finish'])).toEqual(
      words(`${held} kill-reap remove-gate confirm-finish
        ${recover} ${blocked}`),
    );
    expect(expand(guard['owner-stuck'])).toEqual(
      words(`${helper} kill-reap watchdog confirm-exit ${recover}
        remove-gate ${blocked}`),
    );
    expect(expand(guard['live-watchdog'])).toEqual(
      words(`${helper} watchdog confirm-exit inspect-blocked
        remove-gate ${blocked}`),
    );
    expect(expand(guard['owner-exit-unconfirmed'])).toEqual(
      words(`${helper} withhold-exit kill-reap remove-gate confirm-finish
        ${recover} ${blocked}`),
    );
    expect(expand(guard['live-exit-unconfirmed'])).toEqual(
      words(`${helper} withhold-exit remove-gate confirm-finish
        inspect-blocked ${blocked}`),
    );
  });

  it('requires capture before death and three distinct verifier controls', () => {
    const proof = fixture.verification;
    expect(proof.verificationVersion).toBe(profile.verificationVersion);
    expect(proof).toMatchObject({
      case: 'evidence-pair-01',
      operation: 'verify-only',
      verificationVersion: 1,
      trial: 'before',
      boundary: 'capture-before-cleanup',
      maxTranscriptBytes: 2 * (4 + 1048576),
      maxControlBytes: 65536,
      capture: {
        armBefore: 'worker',
        insertBefore: 'kill-reap',
        actions: ['capture-ack', 'release-capture', 'cleanup-ack'],
      },
      fenceControl: {
        case: fixture.case,
        trial: 'after',
        samePath: true,
        distinctRoot: true,
        distinctFence: true,
      },
      actions: words(`matching-proof foreign-proof fence-proof
        inspect-blocked output discard-capture`),
    });
    expect(proof['matching-proof']).toEqual({
      status: 'VERIFIED',
      assertion: 'evidence-match',
      mutant: 'reject-all',
    });
    expect(proof['foreign-proof']).toEqual({
      status: 'REJECTED',
      reason: 'foreign-attempt',
      assertion: 'evidence-foreign',
      mutant: 'accept-all',
    });
    expect(proof['fence-proof']).toEqual({
      status: 'REJECTED',
      reason: 'foreign-attempt',
      assertion: 'evidence-fence',
      mutant: 'attempt-id-only',
    });
    for (const key of matrix.cases[proof.case].instrumented) {
      const { mutant, assertion } = proof[key];
      expect(matrix.controls[mutant]).toEqual([assertion]);
      expect(read('observations.md')).toContain(assertion);
    }
  });

  it('binds normative inputs and a unique disposition for each blocker', () => {
    const entries = readdirSync(root, 'utf8');
    const files = entries.filter((f) => /\.(?:md|json)$/u.test(f));
    expect([...registry.suiteFiles].sort()).toEqual(files.sort());
    expect(registry.suiteFiles).toEqual(
      words(`README.md decisions.md descriptor.json descriptor.schema.json
        interfaces.md observations.md operator.schema.json process.schema.json
        profiles.json schedules.json timer-replay-01.json timer-replay-01.md
        trials.json`),
    );
    const ids = Object.keys(registry.profiles).flatMap(
      (key) => registry.profiles[key].blockedBy ?? [],
    );
    const rows = [...read('decisions.md').matchAll(/^\| `([\w-]+-\d+)`/gmu)];
    expect(rows.map((match) => match[1]).sort()).toEqual(ids.sort());
    expect(new Set(ids).size).toBe(ids.length);
  });
});
