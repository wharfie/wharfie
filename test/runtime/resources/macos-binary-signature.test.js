/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CMD_IMPORT = '../../../src/core/lib/cmd.js';
const SIGNATURE_IMPORT =
  '../../../src/core/resources/builds/macos-binary-signature.js';
const IDENTITY_HASH = '0123456789ABCDEF0123456789ABCDEF01234567';
const CODE_SIGNING_IDENTIFIER_PREFIX = 'io.wharfie.sea.sha256.';

/**
 * @param {Buffer | Uint8Array} bytes
 */
function expectedCodeSigningIdentifier(bytes) {
  return `${CODE_SIGNING_IDENTIFIER_PREFIX}${createHash('sha256')
    .update(bytes)
    .digest('hex')}`;
}

/** @type {ReturnType<typeof jest.fn>} */
let runCmd;
/** @type {ReturnType<typeof jest.fn>} */
let execFileOutput;

/**
 * @param {string} binaryPath - Expected generated SEA path.
 */
function createGenerationBuild(binaryPath) {
  return {
    get: jest.fn((property) =>
      property === 'binaryPath' ? binaryPath : undefined,
    ),
    getSuccessfulBuildEvidence: jest.fn(
      /** @param {Buffer | Uint8Array} _artifactBytes */ (_artifactBytes) => ({
        signing: { mode: 'unsigned' },
      }),
    ),
    advanceSuccessfulBuildEvidence: jest.fn(
      /**
       * @param {Buffer | Uint8Array} _beforeBytes - Unsigned bytes.
       * @param {object} _signing - Canonical signing result.
       * @param {{stagedPath: string}} files - Verified private signing copy.
       */
      async (_beforeBytes, _signing, files) => {
        await fsp.rename(files.stagedPath, binaryPath);
      },
    ),
  };
}

/**
 * Exercise the real SEA generation/commit boundary with a tiny unsigned
 * executable. Only compilation, injection and the OS commands are stand-ins.
 * @param {string} root
 * @param {boolean} [pinned]
 */
async function prepareSigningAttempt(root, pinned = false) {
  const { default: SeaBuild } =
    await import('../../../src/core/resources/builds/sea-build.js');
  const { default: MacOSBinarySignature } = await import(SIGNATURE_IMPORT);
  const binaries = path.join(root, 'binaries');
  jest.replaceProperty(SeaBuild, 'BUILD_DIR', path.join(root, 'builds'));
  jest.replaceProperty(SeaBuild, 'BINARIES_DIR', binaries);
  const source = path.join(root, 'node');
  const unsigned = Buffer.from('original SEA');
  await fsp.writeFile(source, unsigned);
  const build = new SeaBuild({
    name: 'tiny-sea',
    properties: {
      entryCode: 'void 0;',
      resolveDir: root,
      nodeBinaryPath: source,
      nodeVersion: process.versions.node,
      platform: 'darwin',
      architecture: 'arm64',
    },
  });
  jest.spyOn(build, 'assertSeaBuildSupported').mockImplementation(() => {});
  jest.spyOn(build, 'esbuild').mockResolvedValue(undefined);
  const evidence = {
    digest: {
      algorithm: /** @type {const} */ ('sha256'),
      value: createHash('sha256').update(unsigned).digest('base64url'),
    },
    size: unsigned.length,
  };
  jest.spyOn(build, 'seaBuild').mockResolvedValue({
    assetEvidence: {},
    functionAssetEvidence: {},
    codeBundleEvidence: evidence,
    seaBlobEvidence: evidence,
    coreRuntimeDependencyEvidence: null,
  });
  await build.build();
  build.setStatus(SeaBuild.Status.STABLE);
  const binaryPath = build.get('binaryPath');
  const signer = () =>
    new MacOSBinarySignature({
      name: 'sign',
      properties: { binaryPath, appId: 'demo' },
      dependsOn: [build],
      credentials: pinned ? { identityHash: IDENTITY_HASH } : undefined,
    });
  execFileOutput.mockResolvedValue({
    stdout: `1) ${IDENTITY_HASH} "Test"\n`,
  });
  return { build, binaryPath, binaries, unsigned, signer };
}

beforeEach(() => {
  jest.resetModules();
  runCmd = jest.fn(async () => {});
  execFileOutput = jest.fn(async () => ({ stdout: '', stderr: '' }));
  jest.unstable_mockModule(CMD_IMPORT, () => ({
    execFile: jest.fn(),
    execFileOutput,
    runCmd,
  }));
});

afterEach(() => {
  jest.unstable_unmockModule('node:fs');
  jest.restoreAllMocks();
  jest.resetModules();
});

describe('MacOSBinarySignature', () => {
  it.each(['sign', 'replace then exit 1', 'verify', 'ad-hoc verify'])(
    'retries from original bytes and preserves a mutating %s failure',
    async (fault) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sign-retry-'));
      try {
        const { build, binaryPath, binaries, unsigned, signer } =
          await prepareSigningAttempt(root, fault === 'verify');
        const signature = signer();
        signature._MAX_RETRIES = 3;
        signature._MAX_RETRY_TIMEOUT_SECONDS = 0;
        jest.spyOn(console, 'trace').mockImplementation(() => {});
        const failure = new Error(`codesign ${fault} failed`);
        const copies = new Set();
        runCmd.mockImplementation(async (_cmd, args) => {
          const file = args.at(-1);
          if (args.includes('--sign')) {
            expect(path.dirname(path.dirname(file))).toBe(binaries);
            expect((await fsp.stat(path.dirname(file))).mode & 0o777).toBe(
              0o700,
            );
            copies.add(file);
            expect(await fsp.readFile(file)).toEqual(unsigned);
            if (fault === 'replace then exit 1') {
              await fsp.writeFile(`${file}.new`, 'failed signer output');
              await fsp.rename(`${file}.new`, file);
              throw failure;
            }
            await fsp.appendFile(file, 'partial signature');
            if (fault === 'sign') throw failure;
          } else {
            expect(copies.has(file)).toBe(true);
            expect(args).toEqual([
              '--verify',
              '--strict',
              fault === 'verify'
                ? `-R=identifier "io.wharfie.app.demo" and certificate leaf = H"${IDENTITY_HASH}"`
                : `-R=identifier "${expectedCodeSigningIdentifier(unsigned)}"`,
              file,
            ]);
            throw failure;
          }
        });
        await expect(signature.reconcile()).rejects.toBe(failure);
        expect(copies.size).toBe(3);
        expect(signature.has('signingResult')).toBe(false);
        expect(await fsp.readdir(binaries)).toEqual([
          path.basename(binaryPath),
        ]);
        expect(await fsp.readFile(binaryPath)).toEqual(unsigned);
        expect(build.getSuccessfulBuildEvidence(unsigned).signing.mode).toBe(
          'unsigned',
        );

        runCmd.mockImplementation(async (_cmd, args) => {
          if (args.includes('--sign')) await fsp.appendFile(args.at(-1), 'ok');
        });
        await signature.reconcile();
        const final = await fsp.readFile(binaryPath);
        expect(final.toString()).toBe('original SEAok');
        expect(build.getSuccessfulBuildEvidence(final).signing).toEqual(
          signature.get('signingResult'),
        );
        expect((await fsp.stat(binaryPath)).mode & 0o777).toBe(0o700);
        expect(await fsp.readdir(binaries)).toEqual([
          path.basename(binaryPath),
        ]);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(['replace', 'rewrite', 'replace after reread'])(
    'refuses a staging change before codesign (%s)',
    async (action) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sign-swap-'));
      try {
        const { build, binaryPath, unsigned, signer } =
          await prepareSigningAttempt(root);
        const signature = signer();
        const open = fsp.open;
        let swapped = '';
        jest.spyOn(fsp, 'open').mockImplementation(async (...args) => {
          const file = await open(...args);
          const staged = String(args[0]);
          const onWrite = action !== 'replace after reread';
          if (
            !path.basename(path.dirname(staged)).startsWith('.wharfie-sign-') ||
            onWrite !== (args[1] === 'wx')
          ) {
            return file;
          }
          const close = file.close.bind(file);
          file.close = async () => {
            await close();
            swapped = staged;
            if (action === 'rewrite') {
              await fsp.writeFile(staged, 'modified SEA');
            } else {
              const other = path.join(root, 'replacement');
              // Even an identical copy under a new inode is not ours.
              await fsp.writeFile(other, onWrite ? 'modified SEA' : unsigned);
              await fsp.rename(other, staged);
            }
          };
          return file;
        });

        await expect(signature.signBinary()).rejects.toThrow(
          /replaced|changed/,
        );
        expect(swapped).not.toBe('');
        expect(runCmd).not.toHaveBeenCalled();
        expect(await fsp.readFile(binaryPath)).toEqual(unsigned);
        expect(build.getSuccessfulBuildEvidence(unsigned).signing.mode).toBe(
          'unsigned',
        );
        if (action === 'rewrite') {
          await expect(fsp.stat(swapped)).rejects.toMatchObject({
            code: 'ENOENT',
          });
        } else {
          expect(await fsp.readFile(swapped, 'utf8')).toBe(
            action === 'replace' ? 'modified SEA' : 'original SEA',
          );
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(['original', 'verified copy', 'ad-hoc copy'])(
    'refuses to commit if a concurrent writer changes the %s',
    async (target) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sign-change-'));
      try {
        const { build, binaryPath, binaries, unsigned, signer } =
          await prepareSigningAttempt(root, target !== 'ad-hoc copy');
        const signature = signer();
        runCmd.mockImplementation(async (_cmd, args) => {
          if (args.includes('--sign')) {
            await fsp.appendFile(args.at(-1), 'signed');
          } else {
            const file = target === 'original' ? binaryPath : args.at(-1);
            await fsp.writeFile(file, 'replaced by a concurrent writer');
          }
        });
        await expect(signature.signBinary()).rejects.toThrow(
          /changed during macOS signing/,
        );
        expect(signature.has('signingResult')).toBe(false);
        expect(await fsp.readFile(binaryPath, 'utf8')).toBe(
          target === 'original'
            ? 'replaced by a concurrent writer'
            : 'original SEA',
        );
        expect(build.getSuccessfulBuildEvidence(unsigned).signing.mode).toBe(
          'unsigned',
        );
        expect(await fsp.readdir(binaries)).toEqual([
          path.basename(binaryPath),
        ]);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
  );

  it('leaves a foreign replacement alone after strict verification', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sign-foreign-'));
    try {
      const { binaryPath, unsigned, signer } =
        await prepareSigningAttempt(root);
      let foreign = '';
      runCmd.mockImplementation(async (_cmd, args) => {
        const file = args.at(-1);
        if (args.includes('--sign')) {
          await fsp.appendFile(file, 'signed');
        } else {
          foreign = file;
          await fsp.writeFile(`${file}.new`, 'foreign unsigned copy');
          await fsp.rename(`${file}.new`, file);
        }
      });
      await expect(signer().signBinary()).rejects.toThrow(
        /changed during macOS signing/,
      );
      expect(await fsp.readFile(foreign, 'utf8')).toBe('foreign unsigned copy');
      expect(await fsp.readFile(binaryPath)).toEqual(unsigned);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('preserves the original and cleans the stage when committing the rename fails', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sign-rename-'));
    const failure = new Error('failed signing rename');
    const renameSync = jest.fn(() => {
      throw failure;
    });
    jest.unstable_mockModule('node:fs', () => ({ ...fs, renameSync }));
    try {
      const { build, binaryPath, binaries, unsigned, signer } =
        await prepareSigningAttempt(root);
      runCmd.mockImplementation(async (_cmd, args) => {
        if (args.includes('--sign'))
          await fsp.appendFile(args.at(-1), 'signed');
      });
      await expect(signer().signBinary()).rejects.toBe(failure);
      expect(renameSync).toHaveBeenCalledTimes(1);
      expect(await fsp.readFile(binaryPath)).toEqual(unsigned);
      expect(build.getSuccessfulBuildEvidence(unsigned).signing.mode).toBe(
        'unsigned',
      );
      expect(await fsp.readdir(binaries)).toEqual([path.basename(binaryPath)]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('commits exactly one competing signature and its matching evidence', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sign-race-'));
    try {
      const { build, binaryPath, binaries, signer } =
        await prepareSigningAttempt(root);
      const competitors = [signer(), signer()];
      /** @type {(value?: unknown) => void} */
      let release = () => {};
      const ready = new Promise((resolve) => {
        release = resolve;
      });
      let count = 0;
      runCmd.mockImplementation(async (_cmd, args) => {
        if (!args.includes('--sign')) return;
        const index = ++count;
        await fsp.appendFile(args.at(-1), ` signature ${index}`);
        if (index === 2) release();
        await ready;
      });
      const results = await Promise.allSettled(
        competitors.map((signature) => signature.signBinary()),
      );
      expect(results.map((result) => result.status).sort()).toEqual([
        'fulfilled',
        'rejected',
      ]);
      const final = await fsp.readFile(binaryPath);
      expect(final.toString()).toMatch(/^original SEA signature [12]$/);
      expect(build.getSuccessfulBuildEvidence(final).signing.mode).toBe(
        'ad-hoc',
      );
      expect(await fsp.readdir(binaries)).toEqual([path.basename(binaryPath)]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('parses security codesigning identities without retaining the summary', async () => {
    const { parseCodeSigningIdentities } = await import(SIGNATURE_IMPORT);
    const secondHash = '89abcdef0123456789abcdef0123456789abcdef';

    expect(
      parseCodeSigningIdentities(`
  1) ${IDENTITY_HASH} "Developer ID Application: Example One (TEAMONE)"
  2) ${secondHash} "Apple Development: Example Two (TEAMTWO)"
     2 valid identities found
`),
    ).toEqual([
      {
        hash: IDENTITY_HASH,
        name: 'Developer ID Application: Example One (TEAMONE)',
      },
      {
        hash: secondHash.toUpperCase(),
        name: 'Apple Development: Example Two (TEAMTWO)',
      },
    ]);
  });

  it('fails clearly when a temporary keychain has zero or ambiguous identities', async () => {
    const { default: MacOSBinarySignature } = await import(SIGNATURE_IMPORT);
    const signature = new MacOSBinarySignature({
      name: 'identity-selection',
      properties: { binaryPath: '/tmp/example-binary' },
    });

    execFileOutput.mockResolvedValueOnce({
      stdout: '     0 valid identities found\n',
      stderr: '',
    });
    await expect(
      signature.resolveCodeSigningIdentity('/tmp/private.keychain-db'),
    ).rejects.toThrow(/No valid codesigning identity/i);

    execFileOutput.mockResolvedValueOnce({
      stdout: `
  1) ${IDENTITY_HASH} "Identity One"
  2) 89ABCDEF0123456789ABCDEF0123456789ABCDEF "Identity Two"
     2 valid identities found
`,
      stderr: '',
    });
    await expect(
      signature.resolveCodeSigningIdentity('/tmp/private.keychain-db'),
    ).rejects.toThrow(/exactly one codesigning identity.*found 2/i);
  });

  it('retains a completed ad-hoc result without retaining credentials', async () => {
    const sourceDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-ad-hoc-result-'),
    );
    const binaryPath = path.join(sourceDir, 'app');
    const unsignedBytes = Buffer.from('unsigned-binary');
    const signedBytes = Buffer.from('signed-binary');
    await fsp.writeFile(binaryPath, unsignedBytes);
    const generationBuild = createGenerationBuild(binaryPath);
    runCmd.mockImplementation(async (command, args) => {
      if (command !== 'codesign' || !args.includes('--sign')) return;
      const staged = args.at(-1);
      expect(staged).not.toBe(binaryPath);
      expect(await fsp.readFile(staged)).toEqual(unsignedBytes);
      await fsp.writeFile(staged, signedBytes);
      expect(await fsp.readFile(binaryPath)).toEqual(unsignedBytes);
    });

    try {
      const { default: MacOSBinarySignature } = await import(SIGNATURE_IMPORT);
      const signature = new MacOSBinarySignature({
        name: 'ad-hoc-result',
        dependsOn: [/** @type {any} */ (generationBuild)],
        properties: { binaryPath },
      });

      await signature.signBinary();

      expect(signature.get('signingResult')).toEqual({ mode: 'ad-hoc' });
      expect(signature.serialize().properties.signingResult).toEqual({
        mode: 'ad-hoc',
      });
      expect(generationBuild.getSuccessfulBuildEvidence).toHaveBeenCalledWith(
        unsignedBytes,
      );
      expect(
        generationBuild.advanceSuccessfulBuildEvidence,
      ).toHaveBeenCalledWith(
        unsignedBytes,
        { mode: 'ad-hoc' },
        expect.objectContaining({ binaryPath }),
      );
      expect(await fsp.readFile(binaryPath)).toEqual(signedBytes);
      expect(await fsp.readdir(sourceDir)).toEqual(['app']);
    } finally {
      await fsp.rm(sourceDir, { recursive: true, force: true });
    }
  });

  it('derives a stable ad-hoc identifier from unsigned content rather than the private basename', async () => {
    const sourceDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-content-signing-identifier-'),
    );
    const inputs = [
      {
        path: path.join(sourceDir, 'app-build-first-random-name'),
        bytes: Buffer.from('same-unsigned-sea'),
      },
      {
        path: path.join(sourceDir, 'app-build-second-random-name'),
        bytes: Buffer.from('same-unsigned-sea'),
      },
      {
        path: path.join(sourceDir, 'app-build-third-random-name'),
        bytes: Buffer.from('different-unsigned-sea'),
      },
    ];

    try {
      const { default: MacOSBinarySignature } = await import(SIGNATURE_IMPORT);
      for (const input of inputs) {
        await fsp.writeFile(input.path, input.bytes);
        const signature = new MacOSBinarySignature({
          name: path.basename(input.path),
          dependsOn: [/** @type {any} */ (createGenerationBuild(input.path))],
          properties: { binaryPath: input.path },
        });
        await signature.signBinary();
      }

      const codesignCalls = runCmd.mock.calls.filter(
        ([command, args]) => command === 'codesign' && args.includes('--sign'),
      );
      expect(codesignCalls).toHaveLength(inputs.length);
      const identifiers = codesignCalls.map(([, args]) => {
        const identifierFlagIndex = args.indexOf('--identifier');
        expect(identifierFlagIndex).toBeGreaterThanOrEqual(0);
        return args[identifierFlagIndex + 1];
      });
      expect(identifiers).toEqual(
        inputs.map((input) => expectedCodeSigningIdentifier(input.bytes)),
      );
      expect(identifiers[0]).toBe(identifiers[1]);
      expect(identifiers[2]).not.toBe(identifiers[0]);
      for (const [index, input] of inputs.entries()) {
        expect(identifiers[index]).not.toContain(path.basename(input.path));
      }
    } finally {
      await fsp.rm(sourceDir, { recursive: true, force: true });
    }
  });

  it('pins the certificate and logical app across rebuilds and rollback', async () => {
    const sourceDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-pinned-signing-'),
    );
    const binaryPath = path.join(sourceDir, 'app');
    execFileOutput.mockResolvedValue({
      stdout: `1) ${'F'.repeat(40)} "Other"\n2) ${IDENTITY_HASH} "Synthetic Identity"\n`,
      stderr: '',
    });
    try {
      const { default: MacOSBinarySignature } = await import(SIGNATURE_IMPORT);
      for (const [appId, bytes] of [
        ['demo', 'v1'],
        ['demo', 'v2'],
        ['demo', 'v1'],
        ['other-demo', 'v1'],
      ]) {
        await fsp.writeFile(binaryPath, bytes);
        const signature = new MacOSBinarySignature({
          name: 'build-target',
          dependsOn: [/** @type {any} */ (createGenerationBuild(binaryPath))],
          credentials: { identityHash: IDENTITY_HASH.toLowerCase() },
          properties: { binaryPath, appId },
        });
        await signature.signBinary();
        expect(signature.get('signingResult')).toEqual({
          mode: 'identity',
          signer: `Synthetic Identity [${IDENTITY_HASH}]`,
        });
      }
      const calls = runCmd.mock.calls.filter(
        ([cmd, args]) => cmd === 'codesign' && args.includes('--sign'),
      );
      expect(
        calls.map(([, args]) => args[args.indexOf('--identifier') + 1]),
      ).toEqual([
        'io.wharfie.app.demo',
        'io.wharfie.app.demo',
        'io.wharfie.app.demo',
        'io.wharfie.app.other-demo',
      ]);
      for (const [, args] of calls) {
        expect(args[args.indexOf('--sign') + 1]).toBe(IDENTITY_HASH);
        expect(args).not.toContain('--keychain');
      }
      expect(runCmd.mock.calls.some(([cmd]) => cmd === 'security')).toBe(false);
    } finally {
      await fsp.rm(sourceDir, { recursive: true, force: true });
    }
  });

  it('never falls back to ad-hoc signing or publishes unverified pinned signatures', async () => {
    const sourceDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-failed-signing-'),
    );
    const binaryPath = path.join(sourceDir, 'app');
    const build = createGenerationBuild(binaryPath);
    try {
      await fsp.writeFile(binaryPath, 'demo');
      const { default: MacOSBinarySignature } = await import(SIGNATURE_IMPORT);
      const sign = async (/** @type {string} */ identityHash, appId = 'demo') =>
        new MacOSBinarySignature({
          name: 'pinned',
          dependsOn: [/** @type {any} */ (build)],
          credentials: { identityHash },
          properties: { binaryPath, appId },
        }).signBinary();
      for (const invalid of [
        '-',
        '',
        'Any Name',
        'A'.repeat(39),
        `${IDENTITY_HASH}\n`,
      ]) {
        await expect(sign(invalid)).rejects.toThrow(/fingerprint/);
      }
      await expect(sign(IDENTITY_HASH, 'bad.id')).rejects.toThrow(/logical ID/);
      expect(execFileOutput).not.toHaveBeenCalled();
      for (const count of [0, 2]) {
        execFileOutput.mockResolvedValueOnce({
          stdout: `1) ${IDENTITY_HASH} "Test"\n`.repeat(count),
        });
        await expect(sign(IDENTITY_HASH)).rejects.toThrow(/exactly one/);
      }
      expect(runCmd).not.toHaveBeenCalled();
      execFileOutput.mockResolvedValueOnce({
        stdout: `1) ${IDENTITY_HASH} "Test"\n`,
      });
      runCmd.mockImplementation(async (_cmd, args) => {
        if (args.includes('--sign'))
          await fsp.appendFile(args.at(-1), 'signed');
        if (args[0] === '--verify')
          throw new Error('post-sign requirement mismatch');
      });
      await expect(sign(IDENTITY_HASH)).rejects.toThrow(/requirement mismatch/);
      expect(build.advanceSuccessfulBuildEvidence).not.toHaveBeenCalled();
      expect(await fsp.readFile(binaryPath, 'utf8')).toBe('demo');
      expect(await fsp.readdir(sourceDir)).toEqual(['app']);
    } finally {
      await fsp.rm(sourceDir, { recursive: true, force: true });
    }
  });

  it('requires the selected fingerprint on an imported certificate before signing', async () => {
    const { default: MacOSBinarySignature } = await import(SIGNATURE_IMPORT);
    const signature = new MacOSBinarySignature({
      name: 'imported',
      properties: { binaryPath: '/unused', appId: 'demo' },
      credentials: { identityHash: IDENTITY_HASH },
    });
    execFileOutput.mockResolvedValueOnce({
      stdout: `1) ${'C'.repeat(40)} "Matching Name"\n`,
    });
    await expect(
      signature.resolveCodeSigningIdentity('private.keychain-db'),
    ).rejects.toThrow(/does not match/);
    execFileOutput.mockResolvedValueOnce({
      stdout: `1) ${IDENTITY_HASH} "Matching Name"\n`,
    });
    await expect(
      signature.resolveCodeSigningIdentity('private.keychain-db'),
    ).resolves.toBe(IDENTITY_HASH);
    expect(runCmd).not.toHaveBeenCalled();
  });

  it('retains only the public identity name and hash after identity signing', async () => {
    const sourceDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-identity-result-'),
    );
    const binaryPath = path.join(sourceDir, 'app');
    const unsignedBytes = Buffer.from('binary');
    await fsp.writeFile(binaryPath, unsignedBytes);
    const generationBuild = createGenerationBuild(binaryPath);
    const credentials = {
      certificateBase64: Buffer.from('certificate').toString('base64'),
      certificatePassword: 'private-certificate-password',
      keychainPassword: 'private-keychain-password',
    };
    execFileOutput.mockResolvedValue({
      stdout: `  1) ${IDENTITY_HASH} "Portable Test Identity"\n     1 valid identities found\n`,
      stderr: '',
    });

    try {
      const { default: MacOSBinarySignature } = await import(SIGNATURE_IMPORT);
      const signature = new MacOSBinarySignature({
        name: 'identity-result',
        dependsOn: [/** @type {any} */ (generationBuild)],
        credentials,
        properties: { binaryPath },
      });

      await signature.signBinary();

      expect(signature.get('signingResult')).toEqual({
        mode: 'identity',
        signer: `Portable Test Identity [${IDENTITY_HASH}]`,
      });
      const codesignCall = runCmd.mock.calls.find(
        ([command]) => command === 'codesign',
      );
      const identifierFlagIndex = codesignCall?.[1].indexOf('--identifier');
      expect(identifierFlagIndex).toBeGreaterThanOrEqual(0);
      expect(codesignCall?.[1][Number(identifierFlagIndex) + 1]).toBe(
        expectedCodeSigningIdentifier(unsignedBytes),
      );
      const serialized = JSON.stringify(signature.serialize());
      expect(serialized).toContain('Portable Test Identity');
      expect(serialized).toContain(IDENTITY_HASH);
      for (const secret of Object.values(credentials)) {
        expect(serialized).not.toContain(secret);
      }
    } finally {
      await fsp.rm(sourceDir, { recursive: true, force: true });
    }
  });

  it('uses a private signing directory and removes it after signing fails', async () => {
    const sourceDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-signature-test-'),
    );
    const binaryPath = path.join(sourceDir, 'app');
    await fsp.writeFile(binaryPath, 'binary', 'utf8');
    const generationBuild = createGenerationBuild(binaryPath);

    const credentials = {
      certificateBase64: Buffer.from('certificate-bytes').toString('base64'),
      certificatePassword: 'certificate-password-sentinel',
      keychainPassword: 'keychain-password-sentinel',
    };
    /** @type {string | undefined} */
    let signingDir;
    /** @type {number | undefined} */
    let signingDirMode;
    /** @type {number | undefined} */
    let certificateMode;

    execFileOutput.mockResolvedValue({
      stdout: `  1) ${IDENTITY_HASH} "Portable Test Identity"\n     1 valid identities found\n`,
      stderr: '',
    });
    runCmd.mockImplementation(async (command, args) => {
      if (command === 'security' && args[0] === 'create-keychain') {
        signingDir = path.dirname(args[3]);
        signingDirMode = (await fsp.stat(signingDir)).mode & 0o777;
        certificateMode =
          (await fsp.stat(path.join(signingDir, 'certificate.p12'))).mode &
          0o777;
      }
      if (command === 'codesign') {
        throw new Error('codesign-failure-sentinel');
      }
      if (command === 'security' && args[0] === 'delete-keychain') {
        throw new Error('cleanup-failure-sentinel');
      }
    });

    try {
      const { default: MacOSBinarySignature } = await import(SIGNATURE_IMPORT);
      const signature = new MacOSBinarySignature({
        name: 'private-signing',
        dependsOn: [/** @type {any} */ (generationBuild)],
        credentials,
        properties: { binaryPath },
      });

      await expect(signature.signBinary()).rejects.toThrow(
        /macOS signing failed.*cleanup was incomplete.*codesign-failure-sentinel/i,
      );

      expect(signingDir).toEqual(
        expect.stringMatching(/wharfie-macos-signing-[^/]+$/),
      );
      expect(signingDirMode).toBe(0o700);
      expect(certificateMode).toBe(0o600);
      await expect(fsp.stat(String(signingDir))).rejects.toMatchObject({
        code: 'ENOENT',
      });

      const createKeychainCall = runCmd.mock.calls.find(
        ([command, args]) =>
          command === 'security' && args[0] === 'create-keychain',
      );
      const importCall = runCmd.mock.calls.find(
        ([command, args]) => command === 'security' && args[0] === 'import',
      );
      const partitionCall = runCmd.mock.calls.find(
        ([command, args]) =>
          command === 'security' && args[0] === 'set-key-partition-list',
      );
      expect(createKeychainCall?.[2]).toEqual({ sensitiveArgIndexes: [2] });
      expect(importCall?.[2]).toEqual({ sensitiveArgIndexes: [5] });
      expect(partitionCall?.[2]).toEqual({ sensitiveArgIndexes: [5] });
      expect(importCall?.[1][1]).toBe(
        path.join(String(signingDir), 'certificate.p12'),
      );
      expect(importCall?.[1][1]).not.toBe('/tmp/devcert.p12');

      expect(execFileOutput).toHaveBeenCalledWith('security', [
        'find-identity',
        '-v',
        '-p',
        'codesigning',
        path.join(String(signingDir), 'signing.keychain-db'),
      ]);
      const codesignCall = runCmd.mock.calls.find(
        ([command]) => command === 'codesign',
      );
      expect(codesignCall?.[1]).toContain(IDENTITY_HASH);
      expect(codesignCall?.[1].join(' ')).not.toContain('Joseph Van Drunen');
      expect(runCmd).toHaveBeenCalledWith('security', [
        'delete-keychain',
        path.join(String(signingDir), 'signing.keychain-db'),
      ]);

      const serialized = JSON.stringify(signature.serialize());
      for (const secret of Object.values(credentials)) {
        expect(serialized).not.toContain(secret);
      }
    } finally {
      await fsp.rm(sourceDir, { recursive: true, force: true });
    }
  });

  it('rejects partial credentials instead of silently ad-hoc signing', async () => {
    const { default: MacOSBinarySignature } = await import(SIGNATURE_IMPORT);
    const signature = new MacOSBinarySignature({
      name: 'partial-signing',
      credentials: { certificateBase64: 'certificate-only' },
      properties: { binaryPath: '/tmp/example-binary' },
    });

    await expect(signature.signBinary()).rejects.toThrow(
      /requires certificateBase64, certificatePassword, and keychainPassword together/i,
    );
    expect(runCmd).not.toHaveBeenCalled();
    expect(execFileOutput).not.toHaveBeenCalled();
  });

  it('fails a successful signing operation when credential cleanup fails', async () => {
    const sourceDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-signature-cleanup-test-'),
    );
    const binaryPath = path.join(sourceDir, 'app');
    await fsp.writeFile(binaryPath, 'binary', 'utf8');
    const generationBuild = createGenerationBuild(binaryPath);

    execFileOutput.mockResolvedValue({
      stdout: `  1) ${IDENTITY_HASH} "Portable Test Identity"\n     1 valid identities found\n`,
      stderr: '',
    });
    runCmd.mockImplementation(async (command, args) => {
      if (command === 'codesign' && args.includes('--sign')) {
        await fsp.appendFile(args.at(-1), 'signed');
      }
      if (command === 'security' && args[0] === 'delete-keychain') {
        throw new Error('cleanup-failure-sentinel');
      }
    });

    try {
      const { default: MacOSBinarySignature } = await import(SIGNATURE_IMPORT);
      const signature = new MacOSBinarySignature({
        name: 'cleanup-failure',
        dependsOn: [/** @type {any} */ (generationBuild)],
        credentials: {
          certificateBase64: Buffer.from('certificate').toString('base64'),
          certificatePassword: 'certificate-password',
          keychainPassword: 'keychain-password',
        },
        properties: { binaryPath },
      });

      await expect(signature.signBinary()).rejects.toThrow(
        /signing completed.*cleanup was incomplete/i,
      );
      expect(await fsp.readFile(binaryPath, 'utf8')).toBe('binary');
      expect(await fsp.readdir(sourceDir)).toEqual(['app']);
      expect(
        generationBuild.advanceSuccessfulBuildEvidence,
      ).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(sourceDir, { recursive: true, force: true });
    }
  });
});
