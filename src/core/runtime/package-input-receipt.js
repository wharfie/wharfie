import { sha256Base64Url } from './content-id.js';

export const PACKAGE_INPUT_ASSET = 'wharfie-package-inputs-v1';
export const PACKAGE_INPUT_FILE = 'package-inputs.receipt.json';
export const PACKAGE_INPUT_HEADER = '// wharfie.package-inputs v1 ';

/**
 * Read only the receipt sealed into this revision. Never import a developer
 * module to determine whether an application was prepared.
 * @param {{appId: string, assets?: Readonly<{name: string, digest: {value: string}}[]>}} identity - Embedded revision.
 * @param {(name: string) => ArrayBuffer | Uint8Array} getAsset - SEA asset reader.
 * @returns {Record<string, any> | null} - Prepared inventory, or an ordinary application.
 */
export function readPackageInputReceipt({ appId, assets }, getAsset) {
  const entry = assets?.find(({ name }) => name === PACKAGE_INPUT_ASSET);
  if (!entry) return null;
  const bytes = getAsset(entry.name);
  if (sha256Base64Url(bytes) !== entry.digest.value) {
    throw new Error('The embedded package input receipt has changed.');
  }
  const receipt = JSON.parse(
    Buffer.from(new Uint8Array(bytes)).toString('utf8'),
  );
  if (
    receipt?.kind !== 'wharfie.package-inputs' ||
    receipt.schemaVersion !== 1 ||
    receipt.appId !== appId ||
    !Array.isArray(receipt.install)
  ) {
    throw new Error('Invalid package input receipt.');
  }
  return receipt;
}
