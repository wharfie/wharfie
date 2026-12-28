import path from 'node:path';
import { sortCanonicalJsonValue } from '../../../../src/core/runtime/canonical-order.js';
import { createCanonicalJsonSha256Id } from '../../../../src/core/runtime/content-id.js';
import { SINGLE_NODE_DEPLOYMENT_ROOT } from '../../../../src/core/runtime/single-node-cloud-init.js';
import {
  SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_ID_DOMAIN,
  SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_ID_PREFIX,
  SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_KIND,
  SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_SCHEMA_VERSION,
} from '../../../../src/core/runtime/single-node-remote-activation.js';

export const PUBLIC_IPV4 = '203.0.113.40';
export const HOST_FINGERPRINT = `SHA256:${Buffer.alloc(32, 29)
  .toString('base64')
  .replace(/=+$/u, '')}`;

/**
 * @param {Readonly<Record<string, any>>} desired
 * @param {string} incarnationId
 * @param {Readonly<Record<string, any>>} sshIdentity
 */
export function activationEvidence(desired, incarnationId, sshIdentity) {
  const payload = sortCanonicalJsonValue({
    schemaVersion: SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_SCHEMA_VERSION,
    kind: SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_KIND,
    deploymentInstanceId: desired.deploymentInstanceId,
    incarnationId,
    desiredRevisionId: desired.desiredRevisionId,
    address: PUBLIC_IPV4,
    sshHostKey: {
      algorithm: 'ssh-ed25519',
      fingerprint: HOST_FINGERPRINT,
    },
    bootstrap: {
      contractVersion: 1,
      sshPublicKeyFingerprint: sshIdentity.publicKeyFingerprint,
    },
    artifact: {
      artifactId: desired.artifact.artifactId,
      revisionId: desired.artifact.revisionId,
      byteDigest: desired.artifact.byteDigest,
      size: desired.artifact.size,
      remotePath: path.posix.join(
        SINGLE_NODE_DEPLOYMENT_ROOT,
        desired.deploymentInstanceId,
        'artifacts',
        desired.artifact.artifactId,
        'app-sea',
      ),
    },
    service: {
      appId: desired.intent.appId,
      unit: `wharfie-${desired.intent.appId}.service`,
      health: 'healthy',
      activeArtifactId: desired.artifact.artifactId,
      activeRevisionId: desired.artifact.revisionId,
    },
  });
  return Object.freeze({
    ...payload,
    activationEvidenceId: createCanonicalJsonSha256Id({
      domain: SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_ID_DOMAIN,
      prefix: SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_ID_PREFIX,
      value: payload,
      valuePath: 'testActivationEvidence',
    }),
  });
}
