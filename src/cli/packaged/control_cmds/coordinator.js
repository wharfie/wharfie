import { createCoordinatorAuthorityCommand } from '../../../operator/coordinator-authority-command.js';

/**
 * Build a fresh coordinator-authority command scoped to this artifact's
 * immutable embedded application identity.
 * @param {{resolveExpectedIdentity: () => Promise<{appId: string, revisionId?: string}> | {appId: string, revisionId?: string}, inspectAuthority?: typeof import('../../../operator/coordinator-authority-command.js').inspectCoordinatorAuthority, takeoverAuthority?: typeof import('../../../operator/coordinator-authority-command.js').takeoverCoordinatorAuthority, readJsonObjectFile?: typeof import('../../../host/json/json-document-file.js').readOperatorJsonObjectFile, readJsonObjectStdin?: typeof import('../../../host/json/json-document-stdin.js').readOperatorJsonObjectStdin, output?: Partial<import('../../../operator/coordinator-authority-command.js').CoordinatorAuthorityCommandOutput>, processRef?: import('../../../operator/coordinator-authority-command.js').CoordinatorAuthorityCommandProcess}} options - Packaged host seams.
 * @returns {import('commander').Command} - Fresh packaged coordinator command.
 */
export function createPackagedCoordinatorAuthorityCommand(options) {
  if (!options || typeof options.resolveExpectedIdentity !== 'function') {
    throw new TypeError(
      'createPackagedCoordinatorAuthorityCommand requires resolveExpectedIdentity.',
    );
  }
  return createCoordinatorAuthorityCommand({
    allowInspectionStdin: true,
    async resolveIdentity() {
      const identity = await options.resolveExpectedIdentity();
      return { appId: identity.appId };
    },
    inspectAuthority: options.inspectAuthority,
    takeoverAuthority: options.takeoverAuthority,
    readJsonObjectFile: options.readJsonObjectFile,
    readJsonObjectStdin: options.readJsonObjectStdin,
    output: options.output,
    processRef: options.processRef,
  });
}

export default createPackagedCoordinatorAuthorityCommand;
