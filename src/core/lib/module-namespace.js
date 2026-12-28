const MARKER = 'wharfie.module-namespace.v1';

/**
 * Only the wrapper is imported dynamically. It exports the original namespace
 * intact, without resolving a promise with it or inspecting any of its exports.
 * Mark the wrapper itself so CLI loaders need no extra promise continuation
 * and consumers can still accept directly supplied exports.
 * @param {string} specifier - Absolute file URL or the SEA's build-time alias.
 * @returns {string} - JavaScript module URL.
 */
export function moduleNamespaceUrl(specifier) {
  const source = `export * as namespace from ${JSON.stringify(specifier)};
export const wharfieModule = Symbol.for('${MARKER}');`;
  return `data:text/javascript,${encodeURIComponent(source)}`;
}

/**
 * @param {string | URL} specifierUrl - Local file URL with optional query or fragment.
 * @returns {Promise<Readonly<{namespace: Record<string, any>}>>} - Wrapped module namespace.
 */
export async function importModuleNamespace(specifierUrl) {
  const url = new URL(specifierUrl);
  if (url.protocol !== 'file:') {
    throw new TypeError(
      `Module namespace import requires a file: URL, received '${url.protocol}'.`,
    );
  }
  return import(moduleNamespaceUrl(url.href));
}

/**
 * @param {Record<string, any> | null | undefined} value - Loader result or directly supplied exports.
 * @returns {Record<string, any> | null | undefined} - Original module namespace.
 */
export function unwrapModuleNamespace(value) {
  return value?.wharfieModule === Symbol.for(MARKER) ? value.namespace : value;
}
