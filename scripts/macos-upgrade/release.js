import { isDeepStrictEqual } from 'node:util';
import { validateArtifactRecordObservation } from '../../src/core/runtime/artifact-record.js';
import { inspectArtifactBytes } from '../../src/core/runtime/packaged-artifact.js';
import { check, Refusal } from './issues.js';
import { readEmbeddedIdentity } from './sea.js';

/**
 * @typedef {{artifactId: string, revisionId: string, revision: Readonly<import('../../src/core/runtime/application-revision.js').ApplicationRevision>, record: import('../../src/core/runtime/artifact-record.js').ArtifactRecord, signature: import('./tools.js').Signature}} Release
 * @typedef {{reader: import('./files.js').FileReader, tools: import('./tools.js').SystemTools}} Inspection
 */

/**
 * Bind the actual bytes to the package record and to the revision sealed
 * inside them. The executable is never started.
 * @param {string} executable - Retained private copy.
 * @param {string} recordPath - Its package record.
 * @param {import('./files.js').FileReader} reader - Stable reads.
 * @returns {Promise<Pick<Release, 'record'|'revision'>>} - Verified package.
 */
async function identify(executable, recordPath, reader) {
  reader.observe(executable);
  const observation = await inspectArtifactBytes(executable);
  const { architecture, revision, runtime } = await (async () => {
    try {
      return reader.open(executable, {}, readEmbeddedIdentity);
    } catch {
      throw new Refusal('artifact-unsupported');
    }
  })();
  let record;
  try {
    record = validateArtifactRecordObservation(reader.json(recordPath), {
      observation,
      revision,
    });
  } catch {
    throw new Refusal('artifact-mismatch');
  }
  check(
    isDeepStrictEqual({ ...record.target }, { ...runtime.target }),
    'artifact-mismatch',
  );
  check(
    record.target.platform === 'darwin' &&
      record.target.architecture === architecture &&
      architecture === process.arch,
    'target-mismatch',
  );
  return { record, revision };
}

/**
 * @param {import('./plan.js').PlannedRelease} planned - One side of the plan.
 * @param {import('../macos-login-agent.js').LoginProfile} profile - Exact reviewed pins.
 * @param {Inspection} inspection - Read-only dependencies.
 * @returns {Promise<Release>} - Verified code and signature, never a grant.
 */
export async function inspectRelease(planned, profile, { reader, tools }) {
  const { executable } = planned;
  const { record, revision } = await identify(
    executable,
    planned.record,
    reader,
  );
  check(record.appId === profile.appId, 'app-mismatch');
  check(
    profile.artifactIds.includes(record.artifactId),
    'artifact-not-allowed',
  );
  check(tools.verifySignature(executable), 'signature-invalid');
  const { identityHash } = profile;
  // The same requirement that the launcher checks before every start.
  check(
    identityHash === undefined ||
      tools.verifySignature(
        executable,
        `identifier "io.wharfie.app.${record.appId}" and certificate leaf = H"${identityHash}"`,
      ),
    'signature-mismatch',
  );
  const signature = tools.readSignature(executable);
  check(signature, 'signature-invalid');
  const { mode } = record.provenance.signing;
  check(
    mode === (signature.adHoc ? 'ad-hoc' : 'identity'),
    'signature-record-mismatch',
  );
  return {
    artifactId: record.artifactId,
    revisionId: record.revisionId,
    revision,
    record,
    signature,
  };
}

/**
 * @param {string} path - Listed helper.
 * @param {Inspection} inspection - Read-only dependencies.
 * @returns {Promise<{digest: string, requirement: string | null}>} - Bytes and any signing requirement.
 */
export async function inspectHelper(path, { reader, tools }) {
  reader.observe(path, { system: true });
  const { artifactId } = await inspectArtifactBytes(path);
  return {
    digest: artifactId,
    requirement: tools.readSignature(path)?.requirement ?? null,
  };
}
