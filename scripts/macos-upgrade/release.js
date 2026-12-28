import { isDeepStrictEqual } from 'node:util';
import { validateArtifactRecordObservation } from '../../src/core/runtime/artifact-record.js';
import { createSha256Id } from '../../src/core/runtime/content-id.js';
import { hashDescriptor } from './files.js';
import { check, Refusal } from './issues.js';
import { readEmbeddedIdentity } from './sea.js';

/**
 * @typedef {{artifactId: string, revisionId: string, recordDigest: string, revision: Readonly<import('../../src/core/runtime/application-revision.js').ApplicationRevision>, record: import('../../src/core/runtime/artifact-record.js').ArtifactRecord, signature: import('./tools.js').Signature}} Release
 * @typedef {{reader: import('./files.js').FileReader, tools: import('./tools.js').SystemTools}} Inspection
 */

/**
 * Bind the actual bytes to the package record and to the revision sealed
 * inside them. The executable is never started.
 * @param {string} executable - Retained private copy.
 * @param {string} recordPath - Its package record.
 * @param {import('./files.js').FileReader} reader - Stable reads.
 * @returns {Promise<Pick<Release, 'record'|'recordDigest'|'revision'>>} - Verified package.
 */
async function identify(executable, recordPath, reader) {
  const {
    observation,
    architecture,
    revision,
    runtime,
    volumeBoundSupervision,
  } = reader.open(executable, {}, (fd, size) => {
    const observed = hashDescriptor(fd, size);
    try {
      return { observation: observed, ...readEmbeddedIdentity(fd, size) };
    } catch (error) {
      if (error instanceof Refusal && error.code === 'changed-during-check')
        throw error;
      throw new Refusal('artifact-unsupported');
    }
  });
  const recordBytes = reader.bytes(recordPath);
  const recordDigest = createSha256Id({ prefix: 'file', payload: recordBytes });
  let record;
  try {
    const parsed = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(recordBytes),
    );
    record = validateArtifactRecordObservation(parsed, {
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
  check(volumeBoundSupervision, 'supervision-unsupported');
  return { record, recordDigest, revision };
}

/**
 * @param {import('./plan.js').PlannedRelease} planned - One side of the plan.
 * @param {import('../macos-login-agent.js').LoginProfile} profile - Exact reviewed pins.
 * @param {Inspection} inspection - Read-only dependencies.
 * @returns {Promise<Release>} - Verified code and signature, never a grant.
 */
export async function inspectRelease(planned, profile, { reader, tools }) {
  const { executable } = planned;
  const { record, recordDigest, revision } = await identify(
    executable,
    planned.record,
    reader,
  );
  check(record.appId === profile.appId, 'app-mismatch');
  // The embedded manifest has already validated each declared policy. Local
  // supervision additionally requires a policy for every activity, even on
  // the installed side: rollback needs to be able to enroll that worker too.
  const activities = Object.values(revision.contract.activities ?? {});
  check(
    activities.length > 0 &&
      activities.every((activity) => activity.uncertainty),
    'supervision-unsupported',
  );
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
  // Changed entitlement names are public report fields. A property list can
  // also contain arbitrary keys, including private paths and control bytes.
  check(
    signature &&
      Object.keys(signature.entitlements).every((name) =>
        /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/.test(name),
      ),
    'signature-invalid',
  );
  const { mode } = record.provenance.signing;
  check(
    mode === (signature.adHoc ? 'ad-hoc' : 'identity'),
    'signature-record-mismatch',
  );
  return {
    artifactId: record.artifactId,
    revisionId: record.revisionId,
    recordDigest,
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
  const { artifactId } = reader.hash(path, { system: true });
  return {
    digest: artifactId,
    requirement: tools.readSignature(path)?.requirement ?? null,
  };
}
