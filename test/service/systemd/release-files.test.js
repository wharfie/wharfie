import { describe, expect, it } from '@jest/globals';
import { promises as fsp } from 'node:fs';
import path from 'node:path';

import { inspectArtifactBytes } from '../../../src/host/packaged-artifact.js';
import {
  SYSTEMD_USER_SERVICE_RELEASE_PRUNE_MAX_ARTIFACT_BYTES,
  createSystemdUserServiceReleasePruneTombstoneName,
} from '../../../src/service/systemd/systemd-user-service-release-prune.js';
import { REVISION_ID, createHarness } from './manager-fixture.js';

describe('systemd user service manager', () => {
  it('removes authenticated interrupted staging before publishing a release', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    const temporaryDirectory = path.join(
      harness.layout.releasesRoot,
      `.${target.artifactId}.interrupted-stage.tmp`,
    );
    await fsp.mkdir(temporaryDirectory, { mode: 0o700 });
    await fsp.copyFile(
      harness.artifactPath,
      path.join(temporaryDirectory, 'app'),
    );
    // copyFile inherits source mode. A kill before stageRelease's chmod can
    // therefore leave a group-writable child inside the still-private temp.
    await fsp.chmod(path.join(temporaryDirectory, 'app'), 0o770);
    await fsp.writeFile(
      path.join(temporaryDirectory, 'release.json'),
      'incomplete unpublished receipt',
      { mode: 0o400 },
    );
    await fsp.chmod(path.join(temporaryDirectory, 'release.json'), 0o400);

    await expect(harness.operator.update()).resolves.toMatchObject({
      activeArtifactId: target.artifactId,
    });
    await expect(fsp.stat(temporaryDirectory)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      fsp.readFile(
        path.join(harness.layout.releasesRoot, target.artifactId, 'app'),
        'utf8',
      ),
    ).resolves.toBe('packaged-artifact-v2');
  });

  it('recovers staging cleanup after release.json was removed but app remains', async () => {
    let interruptStageCleanup = false;
    const fsOps = /** @type {typeof fsp} */ (
      Object.assign(Object.create(fsp), {
        async unlink(/** @type {import('node:fs').PathLike} */ filePath) {
          if (interruptStageCleanup && String(filePath).endsWith('.tmp/app')) {
            interruptStageCleanup = false;
            throw new Error('injected stage cleanup interruption');
          }
          return await fsp.unlink(filePath);
        },
      })
    );
    const harness = await createHarness({ fsOps });
    await harness.operator.install();
    const stagedArtifactId = `waf1_${Buffer.alloc(32, 9).toString(
      'base64url',
    )}`;
    const temporaryDirectory = path.join(
      harness.layout.releasesRoot,
      `.${stagedArtifactId}.interrupted-prune.tmp`,
    );
    await fsp.mkdir(temporaryDirectory, { mode: 0o700 });
    await fsp.writeFile(path.join(temporaryDirectory, 'app'), 'partial', {
      mode: 0o500,
    });
    await fsp.chmod(path.join(temporaryDirectory, 'app'), 0o500);
    await fsp.writeFile(
      path.join(temporaryDirectory, 'release.json'),
      'partial',
      { mode: 0o400 },
    );
    await fsp.chmod(path.join(temporaryDirectory, 'release.json'), 0o400);
    interruptStageCleanup = true;

    await expect(harness.operator.prune()).rejects.toMatchObject({
      code: 'systemd-user-service-prune-incomplete',
      remediation: 'Retry service prune from the exact selected SEA.',
    });
    await expect(fsp.readdir(temporaryDirectory)).resolves.toEqual(['app']);

    await expect(harness.operator.prune()).resolves.toMatchObject({
      outcome: 'pruned',
      scannedReleaseCount: 1,
      retainedReleaseCount: 1,
      remainingReleaseCount: 1,
      removed: [],
      removedCount: 0,
      resumedPruneCount: 0,
      recoveredStagingCount: 1,
    });
    await expect(fsp.stat(temporaryDirectory)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('refuses receipt-only staging residue and duplicate physical artifact IDs', async () => {
    const receiptOnly = await createHarness();
    await receiptOnly.operator.install();
    const stagedArtifactId = `waf1_${Buffer.alloc(32, 10).toString(
      'base64url',
    )}`;
    const temporaryDirectory = path.join(
      receiptOnly.layout.releasesRoot,
      `.${stagedArtifactId}.receipt-only.tmp`,
    );
    await fsp.mkdir(temporaryDirectory, { mode: 0o700 });
    await fsp.writeFile(
      path.join(temporaryDirectory, 'release.json'),
      'unpublished',
      { mode: 0o400 },
    );
    await fsp.chmod(path.join(temporaryDirectory, 'release.json'), 0o400);

    await expect(receiptOnly.operator.prune()).rejects.toMatchObject({
      code: 'systemd-user-service-prune-release-invalid',
    });
    await expect(fsp.stat(temporaryDirectory)).resolves.toBeDefined();

    const duplicate = await createHarness();
    const selected = await inspectArtifactBytes(duplicate.artifactPath);
    await duplicate.operator.install();
    const duplicateTombstone =
      createSystemdUserServiceReleasePruneTombstoneName({
        artifactId: selected.artifactId,
        revisionId: REVISION_ID,
        size: selected.size,
      });
    await fsp.mkdir(
      path.join(duplicate.layout.releasesRoot, duplicateTombstone),
      { mode: 0o700 },
    );

    await expect(duplicate.operator.prune()).rejects.toMatchObject({
      code: 'systemd-user-service-prune-release-invalid',
    });
    await expect(
      fsp.readFile(
        path.join(duplicate.layout.releasesRoot, selected.artifactId, 'app'),
        'utf8',
      ),
    ).resolves.toBe('packaged-artifact-v1');
  });

  it('enforces release entry and logical-byte bounds before publication', async () => {
    const entryBound = await createHarness();
    const selected = await inspectArtifactBytes(entryBound.artifactPath);
    await entryBound.operator.install();
    let created = 0;
    let candidate = 0;
    while (created < 127) {
      const bytes = Buffer.alloc(32);
      bytes.writeUInt32BE(candidate, 28);
      candidate += 1;
      const artifactId = `waf1_${bytes.toString('base64url')}`;
      if (artifactId === selected.artifactId) continue;
      const tombstone = createSystemdUserServiceReleasePruneTombstoneName({
        artifactId,
        revisionId: REVISION_ID,
        size: 0,
      });
      await fsp.mkdir(path.join(entryBound.layout.releasesRoot, tombstone), {
        mode: 0o700,
      });
      created += 1;
    }
    await fsp.writeFile(entryBound.artifactPath, 'packaged-artifact-v2');
    const entryTarget = await inspectArtifactBytes(entryBound.artifactPath);

    await expect(entryBound.operator.update()).rejects.toThrow(
      /release namespace is full/u,
    );
    await expect(
      fsp.stat(
        path.join(entryBound.layout.releasesRoot, entryTarget.artifactId),
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    const firstBytes = Buffer.from('packaged-artifact-v1');
    const inflatedInspector = async (/** @type {string} */ artifactPath) => {
      const observed = await inspectArtifactBytes(artifactPath);
      const bytes = await fsp.readFile(artifactPath);
      return Object.freeze({
        ...observed,
        size: bytes.equals(firstBytes)
          ? SYSTEMD_USER_SERVICE_RELEASE_PRUNE_MAX_ARTIFACT_BYTES
          : observed.size,
      });
    };
    const byteBound = await createHarness({
      artifactBytes: firstBytes,
      inspectArtifactBytes: inflatedInspector,
    });
    await byteBound.operator.install();
    await fsp.writeFile(byteBound.artifactPath, 'packaged-artifact-v2');
    const byteTarget = await inspectArtifactBytes(byteBound.artifactPath);

    await expect(byteBound.operator.update()).rejects.toThrow(
      /logical artifact-byte limit/u,
    );
    await expect(
      fsp.stat(path.join(byteBound.layout.releasesRoot, byteTarget.artifactId)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a tampered immutable release on idempotent install', async () => {
    const harness = await createHarness();
    const installed = await harness.operator.install();
    const installedPath = path.join(
      harness.layout.releasesRoot,
      installed.activeArtifactId,
      'app',
    );
    await fsp.chmod(installedPath, 0o700);
    await fsp.writeFile(installedPath, 'tampered');

    await expect(harness.operator.status()).resolves.toMatchObject({
      desiredConvergence: {
        disposition: 'conflict',
        basis: null,
      },
    });
    await expect(harness.operator.install()).rejects.toThrow(
      /bytes failed verification/,
    );
  });

  it('rejects a selected release whose target identity was changed', async () => {
    const harness = await createHarness();
    const installed = await harness.operator.install();
    const releasePath = path.join(
      harness.layout.releasesRoot,
      installed.activeArtifactId,
      'release.json',
    );
    const release = JSON.parse(await fsp.readFile(releasePath, 'utf8'));
    release.target.architecture = 'arm64';
    await fsp.chmod(releasePath, 0o600);
    await fsp.writeFile(releasePath, `${JSON.stringify(release, null, 2)}\n`);
    await fsp.unlink(harness.layout.installationPath);

    await expect(harness.operator.status()).resolves.toMatchObject({
      desiredConvergence: {
        disposition: 'conflict',
        basis: null,
      },
    });
    await expect(harness.operator.install()).rejects.toThrow(
      /immutable release disagrees with its reference/,
    );
  });
});
