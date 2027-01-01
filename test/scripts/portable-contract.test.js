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
const { vectors, separatorHex } = json('vectors/ids.json');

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
      { capabilities: [...contract.capabilities, 'signals'] },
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
    expect(lines).toHaveLength(12);
    expect(vectors).toHaveLength(lines.length);
    expect(separatorHex).toBe('00');
    for (const [i, line] of lines.entries()) {
      const { domain, id, sha256 } = vectors[i];
      const bytes = hash(`${domain}\0${line}`);
      expect(bytes.toString('hex')).toBe(sha256);
      expect(id.slice(id.indexOf('_') + 1)).toBe(bytes.toString('base64url'));
    }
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
    expect(values[1].definition).toEqual(
      contract.workflows[fixture.workflowId],
    );
    expect(values[1].revisionId).toBe(vectors[0].id);
    expect(values[2].idempotencyKey).toBe(fixture.name);
    for (const i of [3, 6, 7, 8]) {
      expect(values[i].planId).toBe(vectors[1].id);
      expect(values[i].runId).toBe(vectors[2].id);
    }
    for (const i of [4, 9]) {
      expect(values[i].continuationId).toBe(vectors[i - 1].id);
      expect(values[i + 1].invocationId).toBe(vectors[i].id);
    }
    expect(values[11]).toEqual(json('vectors/order.raw'));
    const malformed = new URL('vectors/reject/utf8.raw', root);
    expect(readFileSync(malformed).toString('hex')).toBe('22c328220a');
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

  it('pairs the same captured proof with opposite verifier controls', () => {
    const proof = fixture.verification;
    const profile = registry.profiles[fixture.profile];
    expect(proof.verificationVersion).toBe(profile.verificationVersion);
    expect(fixture.trials).toContain(proof.trial);
    expect(proof.maxTranscriptBytes).toBe(2 * (4 + 1048576));
    expect(fixture.negative.actions.slice(-4)).toEqual([
      'matching-proof',
      'foreign-proof',
      'inspect-blocked',
      'output',
    ]);
    expect(proof['matching-proof']).toMatchObject({
      status: 'VERIFIED',
      mutant: 'reject-all',
    });
    expect(proof['foreign-proof']).toMatchObject({
      status: 'REJECTED',
      reason: 'START_MISMATCH',
      mutant: 'accept-all',
    });
    for (const key of ['matching-proof', 'foreign-proof']) {
      expect(profile.judgeControls).toContain(proof[key].mutant);
      expect(read('observations.md')).toContain(proof[key].assertion);
    }
  });

  it('binds normative inputs and a unique disposition for each blocker', () => {
    const files = readdirSync(root).filter((f) => /\.(?:md|json)$/u.test(f));
    expect([...registry.suiteFiles].sort()).toEqual(files.sort());
    const profile = registry.profiles[fixture.profile];
    expect(profile.required).toEqual(
      expect.arrayContaining([
        fixture.case,
        fixture.negative.case,
        'evidence-pair-01',
      ]),
    );
    const ids = Object.keys(registry.profiles).flatMap(
      (key) => registry.profiles[key].blockedBy ?? [],
    );
    const rows = [...read('decisions.md').matchAll(/^\| `([\w-]+-\d+)`/gmu)];
    expect(rows.map((match) => match[1]).sort()).toEqual(ids.sort());
    expect(new Set(ids).size).toBe(ids.length);
  });
});
