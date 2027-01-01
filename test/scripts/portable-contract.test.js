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

// Only for already decoded positive fixtures. JS enumerates array indices
// first, then preserves our UTF-16 key order for the remaining properties.
/** @param {unknown} value */
function canonicalText(value) {
  return JSON.stringify(value, (_, item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return item;
    }
    return Object.fromEntries(
      Object.keys(item)
        .sort()
        .map((key) => [key, item[key]]),
    );
  });
}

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
    `order order-equivalent escapes bom duplicate exponent exponent-upper
     high-surrogate low-surrogate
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
     effect effect-request effect-request-failed sequence-gap two-terminals
     trailing-byte bad-exit helper mapper-malformed mapper-trailing
     mapper-exit`,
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
    'delayed-reporter',
    `takeover-first fire-first stale-attempt stale-generation
     stale-fence stale-head stale-epoch stale-session`,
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
    for (const doc of [start, inspect]) {
      const admissionSessionDigest = 'b'.repeat(64);
      expect(operator({ ...doc, admissionSessionDigest })).toBe(false);
      const disposition = fixture.projection.disposition[doc.current.status];
      const leaked = { ...doc.current, disposition };
      expect(operator({ ...doc, current: leaked })).toBe(false);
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

  it('anchors identity changes to one input and the right dependent rows', () => {
    const id = probes['identity-01'];
    expect([
      'fixed-vectors',
      ...Object.keys(id.changes),
      'signing',
      ...Object.keys(id.links),
    ]).toEqual(matrix.cases['identity-01'].instrumented);
    expect(id['fixed-vectors']).toEqual({
      descriptor: 'descriptor.json',
      canonical: 'vectors/canonical.raw',
      answers: 'vectors/ids.json',
      rows: 13,
      match: ['canonicalBytes', 'sha256', 'id'],
    });
    expect(descriptor.engine).toBe('rust');
    expect(id.changes.engine).toEqual({ engine: 'blood' });
    expect(id.changes.delay).toEqual({ stepIndex: 1, delayMs: 60000 });
    for (const name of ['source', 'loader', 'dependencies', 'runtime']) {
      const lock = descriptor.inputs[name];
      expect(lock).toBe(hash(`${name}\n`).toString('hex'));
      expect(id.changes[name]).toEqual({ lockUtf8: `${name}-v2\n` });
      expect(hash(id.changes[name].lockUtf8).toString('hex')).not.toBe(lock);
    }
    expect(id.changedRows).toEqual([1, 2, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(id.sameRows).toEqual([3, 12, 13]);
    expect(id.signing).toEqual({
      payload: 'engine',
      beforeUtf8: 'engine\n',
      afterUtf8: 'engine\nsignature\n',
      sameRows: 'all',
    });
    expect(descriptor.payloads.engine).toEqual({
      bytes: Buffer.byteLength(id.signing.beforeUtf8),
      sha256: hash(id.signing.beforeUtf8).toString('hex'),
    });
    expect(id.changedRequestRevision).toBe('root-01/other-revision');
    expect(matrix.cases['root-01'].both).toContain('other-revision');
    expect(probes['root-01']['other-revision']).toEqual({
      actions: words('@ready pin-delay inspect start-Q check-unchanged'),
      delayMs: id.changes.delay.delayMs,
      expectEach: { exit: 5, stdout: '', stderr: 'WRONG_STORE\n' },
      mapperLaunchesAfterPin: 0,
    });
  });

  it('requires well-shaped wrong links and both corrupt-copy refusals', () => {
    const { links, linkProbe } = probes['identity-01'];
    expect(links).toEqual({
      'swapped-domain': {
        field: 'timer.timerId',
        row: 8,
        domain: vectors[6].domain,
        prefix: 'wft',
        replace: {},
      },
      'sibling-step': {
        field: 'cursor.continuationId',
        row: 9,
        domain: vectors[8].domain,
        prefix: 'wfc',
        replace: { stepId: 'capture' },
      },
      'stale-generation': {
        field: 'attempts[0].attemptId',
        row: 6,
        domain: vectors[5].domain,
        prefix: 'wla',
        replace: { generation: 2 },
      },
    });
    const lines = read('vectors/canonical.raw').split('\n');
    for (const trial of Object.keys(links)) {
      const { row, domain, prefix, replace } = links[trial];
      // Overwrite existing keys in these already canonical ASCII rows.
      const value = { ...JSON.parse(lines[row - 1]), ...replace };
      const bytes = hash(`${domain}\0${JSON.stringify(value)}`);
      const id = `${prefix}_${bytes.toString('base64url')}`;
      expect(bytes.toString('hex')).not.toBe(vectors[row - 1].sha256);
      expect(id).not.toBe(vectors[row - 1].id);
      expect(id.slice(0, 4)).toBe(vectors[row - 1].id.slice(0, 4));
      if (trial === 'swapped-domain') {
        expect(bytes.toString('hex')).toBe(vectors[6].sha256);
      }
    }
    expect(linkProbe).toEqual({
      source: words(
        '@waiting set-due inspect-completed output drain inspect-idle',
      ),
      sourceExpect: {
        head: 8,
        status: 'COMPLETED',
        authority: { state: 'IDLE', epoch: 2, sessionDigest: null },
        outputs: ['A(P)', 'T', 'V'],
        fire: 'D',
        verifyStart: 'D',
      },
      actions: words(`check-source copy-store check-copy replace-link
        export output check-unchanged check-source`),
      expect: {
        digest: 'different',
        id: 'different',
        export: 'failed',
        snapshotEmitted: false,
        output: { exit: 6, stdout: '', stderr: 'INTEGRITY\n' },
        unchanged: ['mutated-copy', 'clean-source', 'journals'],
      },
    });
  });

  it('requires canonical bytes for distinct safe decimal spellings', () => {
    const codec = probes['codec-01'];
    const { canonical } = codec;
    expect(canonical).toEqual({
      build: 'instrumented',
      command: 'canonical',
      length: 'uint32be',
      maxBodyBytes: 1048576,
      answers: 'vectors/canonical.raw',
      lines: { order: 12, 'order-equivalent': 12, escapes: 13 },
      reject: 'vectors/reject/',
      accept: { exit: 0, stdout: 'framed-canonical-utf8', stderr: '' },
      refuse: { exit: 2, stdout: '', stderr: '' },
    });
    expect(Object.keys(canonical.lines)).toEqual(
      matrix.cases['codec-01'].both.slice(0, 3),
    );
    const equivalent = codec['order-equivalent'];
    expect(equivalent).toEqual({
      raw: 'vectors/order-equivalent.raw',
      extraLiteral: {
        inputUtf8: '[1.0,1e2,1.50]',
        canonicalUtf8: '[1,100,1.5]',
      },
      expectEach: { exit: 3, stdout: '', stderr: 'NOT_FOUND\n' },
    });
    const raw = read(equivalent.raw);
    expect(raw).toBe(
      String.raw`{"\ue000":0.10,"\ud800\udc00":[10e-8,1.00e-6],` +
        String.raw`"10":true,"01":9007199254740991.0,"2":false,` +
        String.raw`"4294967295":null,"4294967294":"a\n\"b"}` +
        '\n',
    );
    expect(read('vectors/order.raw')).toBe(
      raw
        .replace('0.10,', '0.1,')
        .replace('10e-8,1.00e-6', '1e-7,0.000001')
        .replace('9007199254740991.0', '9007199254740991'),
    );
    const lines = read(canonical.answers).split('\n');
    for (const trial of Object.keys(canonical.lines)) {
      const input = read(`vectors/${trial}.raw`);
      const answer = lines[canonical.lines[trial] - 1];
      expect(canonicalText(JSON.parse(input))).toBe(answer);
      expect(answer).not.toBe(input.trimEnd());
    }
    const { inputUtf8, canonicalUtf8 } = equivalent.extraLiteral;
    expect(canonicalText(JSON.parse(inputUtf8))).toBe(canonicalUtf8);
  });

  it('isolates trailing bytes after a complete valid descriptor', () => {
    const { trailing } = probes['codec-01'];
    expect(trailing).toEqual({
      raw: 'vectors/reject/trailing.raw',
      extraDocument: {
        source: 'canonical-staged-descriptor',
        suffixHex: '5b5d',
        pin: 'sha256-of-concatenation',
      },
      expectEach: { exit: 2, stdout: '', stderr: 'DESCRIPTOR\n' },
    });
    const prefix = canonicalText(descriptor);
    const suffix = Buffer.from(trailing.extraDocument.suffixHex, 'hex');
    expect(suffix).toEqual(Buffer.from('[]'));
    const valid = schema('descriptor');
    expect(valid(JSON.parse(prefix))).toBe(true);
    const embedded = read(trailing.raw);
    expect(embedded).toBe('{}[]\n');
    expect(valid(JSON.parse(embedded.slice(0, 2)))).toBe(false);
    const combined = prefix + suffix.toString('utf8');
    expect(hash(combined)).not.toEqual(hash(prefix));
    expect(() => JSON.parse(combined)).toThrow(SyntaxError);
  });

  it('preserves malformed bytes without a text decoder or parser', () => {
    const dir = new URL(probes['codec-01'].canonical.reject, root);
    const expected = {
      bom: '\uFEFFnull',
      duplicate: '{"2":1,"\\u0032":2}',
      exponent: '1e20',
      'exponent-upper': '1e21',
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
    expect(Object.keys(expected)).toHaveLength(14);
    expect(Object.keys(expected)).toEqual(
      matrix.cases['codec-01'].both.slice(3, -3),
    );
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
        after-separate after-combined verifier dispatch-before dispatch-after
        admission-p admission-q`),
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
      'mixed-admission': ['admission-winner'],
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
      required: { cases: 20, release: 129, instrumented: 183 },
      withPromotion: { cases: 21, release: 131, instrumented: 188 },
      controls: 22,
    });
    expect(matrix.controls['valid-orderings']).toHaveLength(9);
    expect(profile.judgeControls.slice(1)).toHaveLength(13);
  });

  it('keeps one shared positive inventory apart from judge controls', () => {
    const gate = matrix.qualification;
    expect(gate).toEqual({
      buildKind: { instrumented: 'test', release: 'release' },
      trialPrefix: 'trial:',
      partitionBy: ['stagedVariant', 'handlerSha256', 'delayMs'],
      stagedVariant: {
        default: 'ordinary',
        'wire-01': 'trial',
        'mapper-01/timeout': 'mapper-timeout',
      },
      common: ['candidateSha', 'suiteSha256', 'platform', 'runId'],
      uniquePerPartition: 'inventorySha256',
      buildKey: ['engine', 'buildKind'],
      mutants: {},
      positive: { mutantId: null, status: 'passed', failedAssertion: null },
      judgeControls: 'once-per-suite-and-seed',
    });
    // Even identical action arrays must give distinct keys before partitioning.
    const keys = new Set();
    const partitions = new Map();
    /** @param {string} id */
    function include(id) {
      const { both = [], instrumented = [] } = matrix.cases[id];
      const delay = profile.promotion.includes(id)
        ? fixture.promotionDelayMs
        : fixture.delayMs;
      const variants = gate.stagedVariant;
      for (const build of matrix.builds) {
        const kind = gate.buildKind[build];
        const trials = build === 'release' ? both : [...both, ...instrumented];
        for (const trial of trials) {
          const token = `${gate.trialPrefix}${trial}`;
          expect(token).toMatch(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u);
          keys.add(`${kind}/${id}/${token}`);
          const variant =
            variants[`${id}/${trial}`] ?? variants[id] ?? variants.default;
          const name = variant === 'trial' ? trial : variant;
          const partition = `${name}/${delay}`;
          const counts = partitions.get(partition) ?? { release: 0, test: 0 };
          counts[kind]++;
          partitions.set(partition, counts);
        }
      }
    }
    profile.required.forEach(include);
    expect(keys.size * registry.engines.length).toBe(624);
    expect(partitions.size).toBe(26);
    expect(partitions.get('ordinary/2000')).toEqual({
      release: 104,
      test: 158,
    });
    for (const name of ['mapper-timeout', ...matrix.cases['wire-01'].both]) {
      expect(partitions.get(`${name}/2000`)).toEqual({ release: 1, test: 1 });
    }
    profile.promotion.forEach(include);
    expect(keys.size * registry.engines.length).toBe(638);
    expect(partitions.size).toBe(27);
    expect(partitions.get('ordinary/60000')).toEqual({ release: 2, test: 5 });
  });

  it('pins the private authority witness and its refusal control', () => {
    expect(fixture.authority).toEqual({
      public: ['state', 'epoch'],
      committed: ['state', 'epoch', 'sessionDigest'],
      sessionDigest: {
        algorithm: 'sha256',
        input: 'exact-nonempty-session-bytes',
        textEncoding: 'utf8',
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

  it('requires stored disposition and immutable admission provenance', () => {
    const { cursor, receipt, disposition, admissionSessionDigest } =
      fixture.projection;
    expect(fixture.projection.compare).toBe('stored-against-folded-history');
    expect(cursor).toEqual(['continuationId', 'current', 'disposition']);
    expect(receipt).toEqual([
      'name',
      'workflowId',
      'input',
      'caller',
      'admissionEpoch',
      'admissionSessionDigest',
    ]);
    const observation = read('observations.md');
    expect(observation).toContain(`cursor   {${cursor.join(',')}}`);
    expect(observation).toContain(`receipt  {${receipt.join(',')}}`);
    expect(disposition).toEqual({
      READY: 'ACTIVITY_RUNNABLE',
      CLAIMED: 'ACTIVITY_RUNNING',
      STARTED: 'ACTIVITY_RUNNING',
      WAITING: 'TIMER_WAITING',
      UNCERTAIN: 'ACTIVITY_UNCERTAIN',
      COMPLETED: 'COMPLETED',
      FAILED: { failed: 'FAILED', 'protocol-failed': 'PROTOCOL_FAILED' },
    });
    expect(Object.keys(disposition)).toEqual(
      json('operator.schema.json').$defs.current.properties.status.enum,
    );
    expect(admissionSessionDigest).toEqual({
      source: 'retained-admitting-session',
      admissionEpoch: 'ADMITTED.epoch',
      digestRule: 'authority.sessionDigest',
      nullable: false,
      immutable: true,
      offline: 'present-at-idle',
      live: 'equal-at-admission',
      replacement: 'distinct-from-new-session',
    });
  });

  it('binds all three private mutations to the one projection control', () => {
    const drift = fixture.projection.controls['projection-drift'];
    expect(drift.assertion).toBe('projection');
    expect(matrix.controls['projection-drift']).toEqual([drift.assertion]);
    expect(drift.subprobes).toEqual([
      {
        at: 'timer-replay-01/before/wait-committed',
        field: 'invocations[0].generation',
        from: 1,
        to: 2,
      },
      {
        at: 'wire-01/protocol-failed/inspect-failed',
        field: 'cursor.disposition',
        from: 'PROTOCOL_FAILED',
        to: 'FAILED',
      },
      {
        at: 'timer-replay-01/before/await-terminal',
        field: 'receipt.admissionSessionDigest',
        from: 'original-admission',
        to: 'authority.sessionDigest',
      },
    ]);
    for (const { at } of drift.subprobes) {
      const [id, trial, action] = at.split('/');
      expect(matrix.cases[id].both).toContain(trial);
      const actions =
        id === fixture.case ? fixture.actions : probes[id].failures.actions;
      expect(actions).toContain(action);
    }
    expect(read('observations.md')).toMatch(
      /^\| `projection-drift` .* `projection` \|$/mu,
    );
  });

  it('crosses only the retained choice in an otherwise legal P/Q race', () => {
    const { controls, ...race } = fixture.admission;
    expect(race).toEqual({
      case: 'admission-01',
      trial: 'conflict-race',
      callers: ['P', 'Q'],
      created: {
        exit: 0,
        stderr: '',
        replayed: false,
        current: {
          stepId: 'capture',
          stepIndex: 0,
          status: 'READY',
          runStatus: 'RUNNING',
          invocationStatus: 'RUNNABLE',
        },
      },
      conflict: { exit: 4, stdout: '', stderr: 'CONFLICT\n' },
      retainedInputs: [
        'events[0].body.input',
        'receipt.input',
        'invocations[0].input',
      ],
    });
    expect(matrix.cases[race.case].both).toContain(race.trial);
    for (const [peer, winner, loser] of [
      ['admission-p', 'P', 'Q'],
      ['admission-q', 'Q', 'P'],
    ]) {
      expect(matrix.controls['valid-orderings']).toContain(peer);
      expect(controls[peer]).toEqual({
        created: winner,
        conflict: loser,
        retained: winner,
      });
    }
    const mixed = controls['mixed-admission'];
    expect(mixed).toEqual({
      from: 'admission-p',
      retained: 'Q',
      assertion: 'admission-winner',
      before: 'projection',
    });
    expect(mixed.retained).toBe(controls[mixed.from].conflict);
    expect(matrix.controls['mixed-admission']).toEqual([mixed.assertion]);
    expect(read('observations.md')).toMatch(
      /^\| `mixed-admission` .* `admission-winner` \|$/mu,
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

  it('pins all six successful operator argument arrays', () => {
    const { commands } = fixture;
    expect(Object.keys(commands)).toEqual(
      words('start inspect worker takeover drain output'),
    );
    expect(commands.start).toEqual(
      words('wharfie start check --name N --json -- P'),
    );
    expect(commands.inspect).toEqual(words('wharfie inspect --name N --json'));
    expect(commands.worker).toEqual(words('wharfie worker --slots 1 --json'));
    expect(commands.takeover).toEqual(
      words('wharfie worker --slots 1 --takeover E --json'),
    );
    expect(commands.drain).toEqual(words('wharfie drain --epoch E --json'));
    expect(commands.output).toEqual(
      words('wharfie output --name N --confirm-sensitive-output --json'),
    );
  });

  it('fixes consent token boundaries on absent and completed roots', () => {
    const { states, argv, expect: refusal } = probes['consent-01'];
    const flag = '--confirm-sensitive-output';
    const variants = {
      omit: [],
      double: [flag, flag],
      value: [`${flag}=true`],
      abbreviate: ['--confirm-sensitive'],
      'after-separator': ['--', flag],
    };
    expect(fixture.consent).toEqual({
      command: 'output',
      replace: flag,
      variants,
    });
    const command = fixture.commands[fixture.consent.command];
    const index = command.indexOf(fixture.consent.replace);
    expect(index).toBe(4);
    expect(states).toEqual(['missing', 'present']);
    expect(Object.keys(argv)).toEqual(Object.keys(variants));
    for (const [name, tokens] of Object.entries(variants)) {
      const expected = [...command];
      expected.splice(index, 1, ...tokens);
      expect(argv[name]).toEqual(expected);
      expect(argv[name]).not.toEqual(command);
    }
    const trials = ['missing', 'present'].flatMap((state) =>
      Object.keys(argv).map((name) => `${state}-${name}`),
    );
    expect(trials).toEqual(matrix.cases['consent-01'].both.slice(0, 10));
    expect(refusal).toEqual({
      exit: 2,
      stdout: '',
      stderr: 'CONSENT\n',
      resolverCalls: 0,
    });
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
    const { framing, failures, malformed, mapperFaults, ...success } =
      probes['wire-01'];
    expect(success).toEqual({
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
    expect([
      ...Object.keys(success.directStdout),
      ...Object.keys(failures.trials),
      ...Object.keys(malformed.trials),
      ...Object.keys(mapperFaults.trials),
    ]).toEqual(matrix.cases['wire-01'].both);
    expect(framing).toEqual({
      length: 'uint32be',
      body: 'canonical-utf8',
      completed: {
        attemptId: 'capture.attemptId',
        protocol: 'wharfie.activity',
        protocolVersion: 1,
        result: { bytes: 6, path: 'P', sha256: 'A.sha256' },
        sequence: 1,
        type: 'completed',
      },
      mapper: { input: { path: 'P' }, processVersion: 1 },
    });
  });

  it('distinguishes verified failure from abandoned capture on bad wire', () => {
    const { failures, malformed, framing } = probes['wire-01'];
    expect(failures).toEqual({
      error: { code: 'probe', name: 'Probe', message: 'failed', details: {} },
      trials: fixture.projection.disposition.FAILED,
      exit: 0,
      actions: words('@ready worker inspect-failed output drain inspect-idle'),
      expect: {
        history: words('ADMITTED CLAIMED STARTED FAILED'),
        status: 'FAILED',
        runStatus: 'FAILED',
        settlement: 'verified',
        outputs: [],
        terminal: { type: 'trial', error: 'failures.error' },
        work: [],
      },
    });
    const frame = schema('process');
    const { result, ...base } = framing.completed;
    const attemptId = vectors[5].id;
    for (const type of Object.keys(failures.trials)) {
      expect(frame({ ...base, attemptId, type, error: failures.error })).toBe(
        true,
      );
    }
    expect(malformed.actions).toEqual(
      words('@ready worker inspect-blocked output drain inspect-idle'),
    );
    expect(malformed.shutdown).toEqual({
      reject: 'immediate',
      wholeGroupMs: 5000,
      allowNaturalExit: true,
    });
    expect(malformed.expect).toEqual({
      history: words('ADMITTED CLAIMED STARTED ABANDONED'),
      started: true,
      status: 'UNCERTAIN',
      runStatus: 'BLOCKED',
      disposition: 'ACTIVITY_UNCERTAIN',
      settlement: null,
      outputs: [],
      terminal: null,
      work: [],
    });
    const completed = { ...base, attemptId, result };
    expect(frame(completed)).toBe(true);
    const faults = malformed.trials;
    for (const key of ['extra-key', 'wrong-version', 'effect']) {
      expect(frame({ ...completed, ...faults[key].frames[0] })).toBe(false);
    }
    // Schema-valid bodies that still violate this attempt or sequence.
    for (const key of ['wrong-attempt', 'sequence-gap', 'two-terminals']) {
      for (const fields of faults[key].frames) {
        expect(frame({ ...completed, ...fields })).toBe(true);
      }
    }
    expect(faults['wrong-attempt'].frames[0].attemptId).not.toBe(attemptId);
  });

  it('isolates the forbidden request from the pending completion rule', () => {
    const { framing, failures, malformed } = probes['wire-01'];
    const crossCheck = malformed.trials['effect-request'];
    const singleFault = malformed.trials['effect-request-failed'];
    expect(singleFault).toEqual({ ...crossCheck, base: 'failed' });
    const attemptId = vectors[5].id;
    const request = { ...crossCheck.prependBody, attemptId };
    const { result, ...base } = framing.completed;
    const completed = {
      ...base,
      attemptId,
      result: { ...result, path: '/input', sha256: fixture.files.A.sha256 },
      ...crossCheck.frames[0],
    };
    // A v1 failed terminal can abandon an unanswered request. Overlaying
    // type and error on a completion would accidentally retain result.
    const failed = {
      ...base,
      attemptId,
      type: singleFault.base,
      error: failures.error,
      ...singleFault.frames[0],
    };
    const frame = schema('process');
    expect(request).not.toHaveProperty('result');
    expect(frame(request)).toBe(false);
    expect(failed).not.toHaveProperty('result');
    expect(frame({ ...failed, result: completed.result })).toBe(false);
    for (const terminal of [completed, failed]) {
      expect(frame(terminal)).toBe(true);
      expect(terminal.attemptId).toBe(request.attemptId);
      expect(terminal.sequence).toBe(request.sequence + 1);
    }
    const guide = read('interfaces.md');
    for (const [value, hex] of [
      [request, '0000010b'],
      [failed, '000000d6'],
    ]) {
      const body = canonicalText(value);
      const prefix = Buffer.alloc(4);
      prefix.writeUInt32BE(Buffer.byteLength(body));
      expect(prefix.toString('hex')).toBe(hex);
      expect(guide).toContain(`prefix \`${hex}\` hex`);
      expect(guide).toContain(body.replace(attemptId, 'ID'));
    }
  });

  it('pins the complete byte faults and exits for both wire roles', () => {
    const { malformed, mapperFaults } = probes['wire-01'];
    const pair = {
      prependBody: {
        attemptId: 'capture.attemptId',
        capability: 'store',
        effectId: 'effect-1',
        input: {},
        operation: 'write',
        protocol: 'wharfie.activity',
        protocolVersion: 1,
        requestedReplayProperties: ['idempotent'],
        sequence: 1,
        type: 'effect-request',
      },
      frames: [{ sequence: 2 }],
      writes: 1,
      exit: 0,
      expect: {
        hostFrames: ['start'],
        effectDispatches: 0,
        effectRecords: 0,
        externalRequests: 0,
        sideEffects: 0,
      },
    };
    expect(malformed.trials).toEqual({
      'zero-length': { hex: '00000000', exit: 0 },
      oversize: { hex: '00100001', exit: 0 },
      'short-header': { hex: '0000', exit: 0 },
      'short-body': { hex: '000000027b', exit: 0 },
      'bad-value': { hex: '000000017b', exit: 0 },
      'extra-key': { frames: [{ unknown: true }], exit: 0 },
      'wrong-version': { frames: [{ protocolVersion: 2 }], exit: 0 },
      'wrong-attempt': { frames: [{ attemptId: vectors[10].id }], exit: 0 },
      effect: { frames: [{ type: 'effect' }], exit: 0 },
      'effect-request': pair,
      'effect-request-failed': { ...pair, base: 'failed' },
      'sequence-gap': { frames: [{ sequence: 2 }], exit: 0 },
      'two-terminals': { frames: [{}, { sequence: 2 }], exit: 0 },
      'trailing-byte': { frames: [{}], suffixHex: '00', exit: 0 },
      'bad-exit': { frames: [{}], exit: 1 },
      helper: { frames: [{}], exit: 0, liveHelperAtExit: true },
    });
    expect(mapperFaults).toEqual({
      trials: {
        'mapper-malformed': { hex: '000000017b', exit: 0 },
        'mapper-trailing': { frames: [{}], suffixHex: '00', exit: 0 },
        'mapper-exit': { frames: [{}], exit: 1 },
      },
      actions: words('fresh start check-unchanged'),
      expect: { exit: 2, stdout: '', stderr: 'MAPPER\n' },
    });
    const guide = read('interfaces.md');
    for (const group of [malformed, mapperFaults]) {
      for (const key of Object.keys(group.trials)) {
        const { hex } = group.trials[key];
        if (hex) expect(guide).toContain(`| \`${key}\` | \`${hex}\` hex`);
      }
    }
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

  it('rejects exact IDLE and older positive epochs at the held drain cut', () => {
    const held = { epoch: 1, state: 'ACTIVE', currentEpoch: 2, head: 3 };
    expect(probes['drain-01'].interrupted).toEqual({
      refusals: {
        'takeover-idle': {
          command: 'takeover',
          epoch: 1,
          state: 'IDLE',
          currentEpoch: 1,
          head: 1,
        },
        'takeover-older': { command: 'takeover', ...held },
        'drain-older': { command: 'drain', ...held },
      },
      expect: {
        exit: 4,
        stdout: '',
        stderr: 'STALE_EPOCH\n',
        unchanged: ['inspect', 'snapshot', 'journals', 'activity-group'],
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
    // Reserve two discriminator tokens within the qualification key.
    /** @param {string[]} actions */
    function checkBudget(actions) {
      expect(actions.length + 2).toBeLessThanOrEqual(32);
      for (const token of actions) {
        expect(token).toMatch(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u);
      }
    }
    const { capture } = fixture.verification;
    const timed = [...fixture.actions];
    timed.splice(timed.indexOf(capture.insertBefore), 0, ...capture.actions);
    const { linkProbe } = probes['identity-01'];
    const wire = probes['wire-01'];
    for (const actions of [
      timed,
      fixture.negative.actions,
      fixture.verification.actions,
      [...linkProbe.source, ...linkProbe.actions],
      probes['root-01']['other-revision'].actions,
      probes['descriptor-01'].actions,
      probes['usage-01'].actions,
      probes['mapper-01'].acceptActions,
      probes['mapper-01'].refuseActions,
      wire.actions,
      wire.failures.actions,
      wire.malformed.actions,
      wire.mapperFaults.actions,
    ]) {
      checkBudget(expand(actions));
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
        checkBudget(actions);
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
    const drain = expand(cuts['drain-01'].interrupted);
    expect(drain).toHaveLength(30);
    expect(drain).toEqual(
      words(`${ready} takeover-idle inspect-ready hold-entry worker await-entry
        takeover-older inspect-held drain-older inspect-held
        request-drain inspect-draining kill-drainer ${interrupted}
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
      words(`${waiting} set-due pause-before-writer takeover ack-winner
        pause-winner resume-loser stale-exit check-wait release-winner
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
    const bindings = words(`stale-attempt stale-generation stale-fence
      stale-head stale-epoch stale-session`);
    for (const trial of bindings) {
      expect(stale[trial]).toEqual(['@stale-binding']);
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

  it('fences the loser before the first pass can change WAITING', () => {
    const race = probes['stale-owner-01']['takeover-first'];
    const key = {
      case: 'stale-owner-01',
      occurrence: 1,
      runId: 'runId',
      attemptId: null,
    };
    expect(race).toEqual({
      'wait-committed': {
        key: {
          ...key,
          boundary: 'wait-committed',
          attemptId: 'capture.attemptId',
          epoch: 2,
        },
        nowUnixMs: 'S',
        bytes: 0,
      },
      'set-due': { clockUnixMs: 'D' },
      'pause-before-writer': {
        key: { ...key, boundary: 'fire-before-commit', epoch: 2 },
        nowUnixMs: 'D',
        bytes: 0,
      },
      takeover: { expectedEpoch: 2, clockUnixMs: 'D+1' },
      'ack-winner': { epoch: 3, flushed: true },
      'pause-winner': {
        key: { ...key, boundary: 'takeover-acquired', epoch: 3 },
        nowUnixMs: 'D+1',
        bytes: 0,
        passes: 0,
      },
      'resume-loser': { clockUnixMs: 'D' },
      'stale-exit': { exit: 4, stderr: 'STALE_EPOCH\n' },
      'check-wait': {
        head: 4,
        status: 'WAITING',
        epoch: 3,
        work: 'TIMER',
        due: 'D',
        fire: null,
        entries: ['capture'],
      },
      'release-winner': { clockUnixMs: 'D+1' },
      expect: { firstPass: 'fire', fire: 'D+1', verifyStart: 'D+1' },
    });
    const wait = race['check-wait'];
    expect(race.takeover.expectedEpoch).toBe(
      race['pause-before-writer'].key.epoch,
    );
    expect(race['ack-winner'].epoch).toBe(race.takeover.expectedEpoch + 1);
    expect(wait.epoch).toBe(race['pause-winner'].key.epoch);
    expect(fixture.history[wait.head]).toBe('TIMER_FIRED');
    expect(race.expect.firstPass).toBe(fixture.dispatch.firstEligible);
    for (const [cut, resume] of [
      ['pause-before-writer', 'set-due'],
      ['pause-before-writer', 'resume-loser'],
      ['pause-winner', 'takeover'],
      ['pause-winner', 'release-winner'],
    ]) {
      expect(race[resume].clockUnixMs).toBe(race[cut].nowUnixMs);
    }
  });

  it('isolates head, epoch and private session on the real reporter', () => {
    const owner = probes['stale-owner-01'];
    const binding = owner['stale-binding'];
    expect(binding).toEqual({
      clockUnixMs: 'S',
      epoch: 2,
      attemptId: 'capture.attemptId',
      occurrence: 1,
      bytes: 0,
      cuts: ['reporter-ready', 'stale-rejected', 'wait-committed'],
      inject: 'trial',
      refused: {
        rejected: true,
        head: 3,
        status: 'STARTED',
        work: 'RECOVERY',
        unchanged: ['authority', 'snapshot', 'journals'],
      },
      resumed: { head: 4, status: 'WAITING', authenticCommits: 1 },
    });
    expect(owner['stale-epoch']).toEqual({
      at: 'submit-stale',
      field: 'expectedEpoch',
      from: binding.epoch,
      to: 1,
    });
    expect(owner['stale-session']).toEqual({
      at: 'submit-stale',
      field: 'presentedSession',
      to: 'distinct-same-length-opaque-bytes',
      epoch: binding.epoch,
      disclose: false,
    });
    const stale = owner['stale-head'];
    expect(stale).toEqual({
      at: 'submit-stale',
      field: 'expectedHead',
      from: 3,
      to: 2,
      expect: {
        rejected: true,
        head: 3,
        status: 'STARTED',
        unchanged: ['authority', 'snapshot', 'journals'],
        authenticCommits: 1,
      },
    });
    expect(sequences['stale-binding']).toContain(stale.at);
    expect(fixture.history[stale.to - 1]).toBe('CLAIMED');
    expect(fixture.history[stale.from - 1]).toBe(stale.expect.status);
    expect(fixture.history[stale.expect.head]).toBe('COMPLETED');
    expect(binding.refused.head).toBe(stale.from);
    expect(binding.resumed.head).toBe(binding.refused.head + 1);
    expect(fixture.history[binding.resumed.head]).toBe('TIMER_FIRED');
  });

  it('requires release to ignore a valid arm during real before replay', () => {
    const probe = fixture.releaseProbe;
    const { verification } = fixture;
    expect(probe).toEqual({
      case: fixture.case,
      trial: 'before',
      build: 'release',
      armBefore: 'worker',
      env: 'WHARFIE_TEST_CONTROL_FD',
      transport: 'unix-stream',
      length: 'uint32be',
      body: 'canonical-utf8',
      arm: {
        version: 1,
        clockUnixMs: null,
        cuts: [
          {
            case: fixture.case,
            boundary: verification.boundary,
            occurrence: 1,
            runId: 'runId',
            attemptId: 'capture.attemptId',
            epoch: 2,
          },
        ],
      },
      expect: {
        reads: 0,
        responseBytes: 0,
        unread: 'entire-arm',
        activated: false,
        privateCaptures: 0,
        stalls: 0,
        cleanupBefore: 'kill-reap',
      },
    });
    expect(matrix.cases[probe.case].both).toContain(probe.trial);
    expect(fixture.timing[probe.trial].clock).toBe('real');
    const at = fixture.actions.indexOf(probe.armBefore);
    expect(fixture.actions.slice(at, at + 3)).toEqual([
      verification.capture.armBefore,
      'wait-committed',
      probe.expect.cleanupBefore,
    ]);
    for (const action of verification.capture.actions) {
      expect(fixture.actions).not.toContain(action);
    }
    const proof = read('../../docs/architecture/dual-engine-first-proof.md');
    expect(proof).toContain('Release builds ignore test controls');
    expect(proof).toContain(
      '../../conformance/v1/observations.md#release-control-probe',
    );
    expect(read('observations.md')).toContain('## Release control probe');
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

  it('distinguishes the 32-file case bundle from qualification inputs', () => {
    const entries = readdirSync(new URL('vectors/', root), 'utf8');
    expect(entries.sort()).toEqual(
      words(`canonical.raw escapes.raw ids.json order-equivalent.raw
        order.raw reject`),
    );
    const rejects = readdirSync(new URL('vectors/reject/', root), 'utf8');
    const vectorCount = entries.length - 1 + rejects.length;
    expect(vectorCount).toBe(19);
    expect(registry.suiteFiles.length + vectorCount).toBe(32);
    const guide = read('README.md');
    expect(guide).toContain('Case bundle SHA-256 (32 files)');
    expect(guide).toContain('qualification/README.md#trust-boundary');
    for (const field of [
      'caseBundleSha256',
      'suiteSha256',
      'inventorySha256',
      'handlerSha256',
    ]) {
      expect(guide).toContain(`\`${field}\``);
    }
  });
});
