import { Command } from 'commander';
import { getLocalAppStorageLayout } from '../../../../lib/config/local-app-storage-context.js';
import { assertApplicationRevisionId } from '../../../../runtime/application-revision.js';
import {
  backupColdCheckpoint,
  restoreColdCheckpoint,
} from '../../../../runtime/cold-checkpoint.js';
import { CheckpointRefusal } from '../../../../runtime/cold-checkpoint-history.js';
import { LOCAL_APP_DATA_ROOT_ENVIRONMENT_VARIABLE } from '../../../../runtime/local-app-storage.js';
import {
  getRunningExecutablePath,
  inspectArtifactBytes,
} from '../../../../runtime/packaged-artifact.js';

/**
 * @param {'backup'|'restore'} action - Cold maintenance operation.
 * @param {() => Promise<{appId: string, revisionId?: string}>} resolveIdentity - Embedded identity only.
 * @param {{exitCode: number | undefined}} [processRef] - Exit status sink.
 * @returns {Command} - Packaged-only, offline command.
 */
export function createPackagedCheckpointCommand(
  action,
  resolveIdentity,
  processRef,
) {
  const command = new Command(action)
    .allowExcessArguments(false)
    .requiredOption(
      '--file <absolute-path>',
      'Private checkpoint file outside the data root',
    )
    .option('--json', 'Print one redacted receipt');
  if (action === 'backup') {
    command
      .description('Export a stopped local app to a new private checkpoint')
      .requiredOption(
        '--confirm-stopped',
        'All clients, workers and service restarts are stopped',
      )
      .requiredOption(
        '--confirm-sensitive-output',
        'Export unredacted history, logs and state',
      );
  } else {
    command
      .description('Restore offline to an absent, explicit WHARFIE_DATA_ROOT')
      .requiredOption(
        '--manifest-sha256 <hex>',
        'Trusted digest from the original backup receipt',
      )
      .requiredOption(
        '--confirm-source-fenced',
        'All previous owners are disabled and cannot restart',
      );
  }
  return command.action(async (options) => {
    try {
      const layout = getLocalAppStorageLayout();
      const { appId, revisionId } = await resolveIdentity();
      assertApplicationRevisionId(revisionId);
      if (!layout || layout.appId !== appId) {
        throw new CheckpointRefusal(
          'Require the packaged application storage context.',
        );
      }
      if (
        action === 'restore' &&
        process.env[LOCAL_APP_DATA_ROOT_ENVIRONMENT_VARIABLE] !==
          layout.dataRoot
      ) {
        throw new CheckpointRefusal(
          'Set WHARFIE_DATA_ROOT to a fresh absolute path.',
        );
      }
      const { artifactId } = await inspectArtifactBytes(
        getRunningExecutablePath(),
      );
      const identity = { appId, revisionId, artifactId };
      const request = { identity, layout, file: options.file };
      const result =
        action === 'backup'
          ? await backupColdCheckpoint(request)
          : await restoreColdCheckpoint({
              ...request,
              manifestSha256: options.manifestSha256,
            });
      const receipt = {
        kind: `wharfie.application.${action}`,
        schemaVersion: 1,
        ...identity,
        ...result,
      };
      console.log(
        options.json
          ? JSON.stringify(receipt)
          : `${action === 'backup' ? 'Backed up' : 'Restored'} ${appId} (${result.runs} runs). App remains stopped.\n` +
              `Manifest SHA-256: ${result.manifestSha256}` +
              (action === 'backup'
                ? '\nKeep this digest separately with the matching executable.'
                : '') +
              (result.rollbackArtifactId
                ? `\nThe installed Linux service also needs its rollback executable: ${result.rollbackArtifactId}`
                : ''),
      );
    } catch (error) {
      (processRef ?? process).exitCode = 1;
      console.error(
        error instanceof CheckpointRefusal
          ? error.message
          : `Cannot complete ${action}. Check private paths, permissions, space and store integrity; keep the app stopped.`,
      );
    }
  });
}
