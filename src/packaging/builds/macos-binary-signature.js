import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { lstatSync, promises, rmdirSync } from 'node:fs';

import { execFileOutput, runCmd } from './cmd.js';
import { assertLogicalId } from '../../contracts/logical-id.js';
import BaseResource from '../bundle/resources/base-resource.js';
import {
  removePrivateBuildFile,
  writePrivateBuildFile,
} from '../bundle/private-build-file.js';
import {
  assertSigningFile,
  digestSigningFile,
  signingFileIdentity,
} from './lib/sea-signing-file.js';
import {
  getMacOSSigningCredentials,
  setMacOSSigningCredentials,
} from './lib/macos-signing-credentials.js';

const CODE_SIGNING_IDENTITY_PATTERN =
  /^\s*\d+\)\s+([0-9a-f]{40,64})\s+"([^"]+)"\s*$/gim;
const CODE_SIGNING_IDENTIFIER_PREFIX = 'io.wharfie.sea.sha256.';

/**
 * Derive a stable codesign identifier from the exact unsigned SEA bytes.
 * This prevents codesign from falling back to the private build filename,
 * whose random suffix is intentionally not part of artifact identity.
 * @param {string} digest - Base64url SHA-256 of the exact unsigned SEA bytes.
 * @returns {string} - Stable reverse-DNS-style codesign identifier.
 */
function createCodeSigningIdentifier(digest) {
  return `${CODE_SIGNING_IDENTIFIER_PREFIX}${Buffer.from(digest, 'base64url').toString('hex')}`;
}

/**
 * @param {string} directory - Private staging directory.
 * @param {import('node:fs').BigIntStats} owner - Identity at creation.
 * @returns {boolean} - Whether the attempt still owns this directory.
 */
function ownsStagingDirectory(directory, owner) {
  const current = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
  return (
    current !== undefined &&
    current.isDirectory() &&
    current.dev === owner.dev &&
    current.ino === owner.ino &&
    current.birthtimeNs === owner.birthtimeNs
  );
}

/**
 * @typedef CodeSigningIdentity
 * @property {string} hash - Public certificate identity hash.
 * @property {string} name - Public certificate identity name.
 */

/**
 * Parse valid identities rendered by `security find-identity -v`.
 * @param {string} output - `security` command output.
 * @returns {{ hash: string, name: string }[]} - Valid identities.
 */
export function parseCodeSigningIdentities(output) {
  return Array.from(String(output).matchAll(CODE_SIGNING_IDENTITY_PATTERN)).map(
    (match) => ({ hash: match[1].toUpperCase(), name: match[2] }),
  );
}

/**
 * @typedef {('darwin'|'win'|'linux')} SeaBinaryPlatform
 */
/**
 * @typedef {('x64'|'arm64')} SeaBinaryArch
 */
/**
 * @typedef MacOSBinarySignatureProperties
 * @property {string | function(): string} binaryPath - binaryPath.
 * @property {string} [appId] - Logical app identity from the sealed manifest.
 * @property {string | function(): string} [entitlements] - entitlements.
 */

/**
 * @typedef MacOSBinarySignatureOptions
 * @property {string} name - name.
 * @property {string} [parent] - parent.
 * @property {import('../bundle/resources/reconcilable.js').default.Status} [status] - status.
 * @property {import('../bundle/resources/reconcilable.js').default[]} [dependsOn] - dependsOn.
 * @property {Partial<import('./lib/macos-signing-credentials.js').MacOSSigningCredentials> | import('./lib/macos-signing-credentials.js').MacOSSigningCredentialsProvider} [credentials] - Ephemeral signing credentials or provider.
 * @property {MacOSBinarySignatureProperties & import('../bundle/resources/typedefs.js').SharedProperties} properties - properties.
 */

class MacOSBinarySignature extends BaseResource {
  /**
   * @param {MacOSBinarySignatureOptions} options - SeaBuild Class Options
   */
  constructor({ name, parent, status, dependsOn, credentials, properties }) {
    const propertiesWithDefaults = /** @type {Record<string, any>} */ ({
      entitlements: MacOSBinarySignature.DEFAULT_ENTITLEMENTS,
      ...properties,
    });
    delete propertiesWithDefaults.macosCertBase64;
    delete propertiesWithDefaults.macosCertPassword;
    delete propertiesWithDefaults.macosKeychainPassword;
    delete propertiesWithDefaults.macosSigningCredentials;
    super({
      name,
      parent,
      status,
      dependsOn,
      properties: propertiesWithDefaults,
    });
    setMacOSSigningCredentials(this, credentials);
  }

  /**
   * @returns {Readonly<import('./lib/macos-signing-credentials.js').MacOSSigningCredentials>} - credentials.
   */
  getMacOSSigningCredentials() {
    return getMacOSSigningCredentials(this);
  }

  /**
   * Setup an isolated macOS keychain for signing.
   * @param {string} keychainPath - keychainPath.
   * @param {string} certificatePath - certificatePath.
   * @returns {Promise<void>}
   */
  async setupMacKeychain(keychainPath, certificatePath) {
    const { certificatePassword, keychainPassword } =
      this.getMacOSSigningCredentials();

    // Apple's headless `security` CLI requires these password flags. They are
    // transiently visible in the child argv, so command-error rendering must
    // redact the corresponding argument positions.
    await runCmd(
      'security',
      ['create-keychain', '-p', keychainPassword, keychainPath],
      { sensitiveArgIndexes: [2] },
    );
    await runCmd(
      'security',
      ['unlock-keychain', '-p', keychainPassword, keychainPath],
      { sensitiveArgIndexes: [2] },
    );
    await runCmd('security', [
      'set-keychain-settings',
      '-t',
      '3600',
      '-u',
      keychainPath,
    ]);
    await runCmd(
      'security',
      [
        'import',
        certificatePath,
        '-k',
        keychainPath,
        '-P',
        certificatePassword,
        '-T',
        '/usr/bin/codesign',
      ],
      { sensitiveArgIndexes: [5] },
    );
    await runCmd(
      'security',
      [
        'set-key-partition-list',
        '-S',
        'apple-tool:,apple:',
        '-s',
        '-k',
        keychainPassword,
        keychainPath,
      ],
      { sensitiveArgIndexes: [5] },
    );
  }

  /**
   * Resolve the single identity imported into the private keychain.
   * @param {string} keychainPath - keychainPath.
   * @returns {Promise<string>} - Identity hash accepted by codesign.
   */
  async resolveCodeSigningIdentity(keychainPath) {
    return (await this.resolveCodeSigningIdentityDetails(keychainPath)).hash;
  }

  /**
   * A host keychain must have exactly one match for an explicit pin.
   * Imports must still contain exactly one valid signing identity.
   * @param {string} [keychainPath] - Isolated keychain for an imported certificate.
   * @returns {Promise<CodeSigningIdentity>} - Public identity details.
   */
  async resolveCodeSigningIdentityDetails(keychainPath) {
    const { identityHash } = this.getMacOSSigningCredentials();
    if (!keychainPath && !identityHash) {
      throw new Error('Host signing requires a certificate fingerprint.');
    }
    const { stdout } = await execFileOutput('security', [
      'find-identity',
      '-v',
      '-p',
      'codesigning',
      ...(keychainPath ? [keychainPath] : []),
    ]);
    const identities = parseCodeSigningIdentities(stdout);
    if (!keychainPath) {
      const matches = identities.filter(
        (identity) => identity.hash === identityHash,
      );
      if (matches.length !== 1) {
        throw new Error(
          'Expected exactly one valid identity matching the macOS signing fingerprint.',
        );
      }
      return matches[0];
    }
    if (identities.length === 0) {
      throw new Error(
        'No valid codesigning identity was imported into the temporary keychain.',
      );
    }
    if (identities.length > 1) {
      throw new Error(
        `Expected exactly one codesigning identity in the temporary keychain, found ${identities.length}.`,
      );
    }
    if (identityHash && identities[0].hash !== identityHash) {
      throw new Error(
        'Imported macOS signing certificate does not match the selected fingerprint.',
      );
    }
    return identities[0];
  }

  /**
   * Write entitlements into the private signing directory.
   * @param {string} entitlementsPath - entitlementsPath.
   * @returns {Promise<void>}
   */
  async writeEntitlements(entitlementsPath) {
    await promises.writeFile(entitlementsPath, this.get('entitlements'), {
      encoding: 'utf8',
      mode: 0o600,
    });
  }

  async signBinary() {
    // Never allow a failed re-sign attempt to leave a stale successful result.
    delete this.properties.signingResult;
    const credentials = this.getMacOSSigningCredentials();
    const suppliedCredentialCount = [
      credentials.certificateBase64,
      credentials.certificatePassword,
      credentials.keychainPassword,
    ].filter(Boolean).length;
    if (suppliedCredentialCount > 0 && suppliedCredentialCount < 3) {
      throw new Error(
        'macOS signing requires certificateBase64, certificatePassword, and keychainPassword together.',
      );
    }
    const hasSigningCredentials = suppliedCredentialCount === 3;
    const generationBuild = /** @type {any | undefined} */ (
      Array.isArray(this.dependsOn)
        ? this.dependsOn.find((dependency) => {
            const candidate = /** @type {any} */ (dependency);
            return (
              typeof candidate?.getSuccessfulBuildEvidence === 'function' &&
              typeof candidate?.advanceSuccessfulBuildEvidence === 'function'
            );
          })
        : undefined
    );
    if (!generationBuild) {
      throw new Error(
        'macOS signing requires a SEA build with committed generation evidence.',
      );
    }
    const binaryPath = this.get('binaryPath');
    if (binaryPath !== generationBuild.get('binaryPath')) {
      throw new Error(
        'macOS signing binaryPath does not match its SEA build generation.',
      );
    }
    const original = signingFileIdentity(binaryPath);
    const beforeSigningBytes = Buffer.allocUnsafe(Number(original.size));
    const unsignedDigest = await digestSigningFile(
      binaryPath,
      original,
      beforeSigningBytes,
    );
    const evidence =
      generationBuild.getSuccessfulBuildEvidence(beforeSigningBytes);
    if (evidence.signing.mode !== 'unsigned') {
      throw new Error('SEA build generation has already been signed.');
    }
    const { identityHash } = credentials;
    const appId = this.get('appId', '');
    if (identityHash) assertLogicalId(appId, 'macOS signing appId');
    const codeSigningIdentifier = identityHash
      ? `io.wharfie.app.${appId}`
      : createCodeSigningIdentifier(unsignedDigest);
    const signingDir = await promises.mkdtemp(
      join(tmpdir(), 'wharfie-macos-signing-'),
    );

    const certificatePath = join(signingDir, 'certificate.p12');
    const entitlementsPath = join(signingDir, 'entitlements.plist');
    const keychainPath = join(signingDir, 'signing.keychain-db');

    /** @type {unknown[]} */
    const signingErrors = [];
    /** @type {{mode: 'ad-hoc'} | {mode: 'identity', signer: string} | undefined} */
    let signingResult;
    /** @type {{directory: string, owner: import('node:fs').BigIntStats, path: string, file?: import('node:fs').BigIntStats} | undefined} */
    let stage;
    let verifiedDigest;
    try {
      await promises.chmod(signingDir, 0o700);
      await this.writeEntitlements(entitlementsPath);

      if (hasSigningCredentials) {
        await promises.writeFile(
          certificatePath,
          Buffer.from(credentials.certificateBase64, 'base64'),
          { mode: 0o600 },
        );
        await this.setupMacKeychain(keychainPath, certificatePath);
      }
      const identity =
        hasSigningCredentials || identityHash
          ? await this.resolveCodeSigningIdentityDetails(
              hasSigningCredentials ? keychainPath : undefined,
            )
          : undefined;
      // codesign can replace its input inode, even on a failing exit. Give
      // each invocation its own private directory on the destination volume.
      const directory = await promises.mkdtemp(
        join(dirname(binaryPath), '.wharfie-sign-'),
      );
      const stagedPath = join(directory, 'executable');
      const owner = lstatSync(directory, { bigint: true });
      stage = { directory, owner, path: stagedPath };
      await promises.chmod(directory, 0o700);
      const staged = await writePrivateBuildFile(
        stagedPath,
        beforeSigningBytes,
        0o700,
      );
      stage.file = staged;
      if (
        (await digestSigningFile(stagedPath, staged)) !== unsignedDigest ||
        !ownsStagingDirectory(directory, owner)
      ) {
        throw new Error('Staged SEA file changed before macOS signing.');
      }
      assertSigningFile(stagedPath, staged);
      try {
        await runCmd('codesign', [
          '--force',
          '--deep',
          '--verify',
          '--options',
          'runtime',
          '--identifier',
          codeSigningIdentifier,
          '--sign',
          identity?.hash ?? '-',
          '--entitlements',
          entitlementsPath,
          ...(hasSigningCredentials ? ['--keychain', keychainPath] : []),
          stagedPath,
        ]);
      } catch (error) {
        // Only the signer is allowed to replace the file. Capture its failed
        // output now, before any asynchronous credential cleanup.
        try {
          if (ownsStagingDirectory(directory, owner)) {
            stage.file = signingFileIdentity(stagedPath);
          }
        } catch {
          // A missing or non-regular output is not ours to unlink.
        }
        throw error;
      }
      if (!ownsStagingDirectory(directory, owner)) {
        throw new Error('SEA staging directory changed during macOS signing.');
      }
      const signed = signingFileIdentity(stagedPath);
      stage.file = signed;
      verifiedDigest = await digestSigningFile(stagedPath, signed);
      assertSigningFile(stagedPath, signed);
      await runCmd('codesign', [
        '--verify',
        '--strict',
        `-R=identifier "${codeSigningIdentifier}"${identity ? ` and certificate leaf = H"${identity.hash}"` : ''}`,
        stagedPath,
      ]);
      assertSigningFile(stagedPath, signed);
      signingResult = identity
        ? { mode: 'identity', signer: `${identity.name} [${identity.hash}]` }
        : { mode: 'ad-hoc' };
    } catch (error) {
      signingErrors.push(error);
    }

    /** @type {Error[]} */
    const cleanupErrors = [];
    if (hasSigningCredentials) {
      try {
        await runCmd('security', ['delete-keychain', keychainPath]);
      } catch {
        cleanupErrors.push(
          new Error('Failed to delete the temporary macOS signing keychain.'),
        );
      }
    }

    try {
      await promises.rm(signingDir, { force: true, recursive: true });
    } catch {
      cleanupErrors.push(
        new Error('Failed to remove the private macOS signing directory.'),
      );
    }

    // Credential cleanup is part of the attempt. Commit only after it succeeds.
    if (
      signingResult &&
      stage?.file &&
      verifiedDigest &&
      cleanupErrors.length === 0
    ) {
      try {
        await generationBuild.advanceSuccessfulBuildEvidence(
          beforeSigningBytes,
          signingResult,
          {
            binaryPath,
            stagedPath: stage.path,
            original,
            signed: stage.file,
            verifiedDigest,
          },
        );
        stage.file = undefined;
      } catch (error) {
        signingErrors.push(error);
      }
    }
    if (stage) {
      try {
        if (ownsStagingDirectory(stage.directory, stage.owner)) {
          if (stage.file) removePrivateBuildFile(stage.path, stage.file);
          // Never recursively delete unexpected files or a replacement.
          rmdirSync(stage.directory);
        }
      } catch (error) {
        if (signingErrors.length || cleanupErrors.length) {
          cleanupErrors.push(
            new Error('Failed to remove the macOS staging directory.', {
              cause: error,
            }),
          );
        } else {
          // The signature and evidence have already committed. Retrying would
          // attempt to sign that same generation a second time.
          console.warn(
            'Could not remove the empty macOS staging directory.',
            error,
          );
        }
      }
    }
    if (signingErrors.length > 0 && cleanupErrors.length > 0) {
      const primary = signingErrors[0];
      throw new AggregateError(
        [...signingErrors, ...cleanupErrors],
        `macOS signing failed and temporary cleanup was incomplete: ${primary instanceof Error ? primary.message : String(primary)}`,
        { cause: primary },
      );
    }
    if (signingErrors.length > 0) throw signingErrors[0];
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        cleanupErrors,
        'macOS signing completed but temporary credential cleanup was incomplete.',
      );
    }
    if (!signingResult) {
      throw new Error('macOS signing completed without a signing result.');
    }
    this._setUNSAFE('signingResult', signingResult);
  }

  async _reconcile() {
    await this.signBinary();
  }

  async _destroy() {}
}

MacOSBinarySignature.DEFAULT_ENTITLEMENTS = `<?xml version="1.0" encoding="UTF-8"?>
  <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
  <plist version="1.0">
  <dict>
    <key>com.apple.security.cs.allow-jit</key>
    <true/>
    <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
    <true/>
    <key>com.apple.security.cs.disable-executable-page-protection</key>
    <true/>
    <key>com.apple.security.cs.allow-dyld-environment-variables</key>
    <true/>
    <key>com.apple.security.cs.disable-library-validation</key>
    <true/>
  </dict>
  </plist>
`;

export default MacOSBinarySignature;
