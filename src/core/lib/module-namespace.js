const MODULE_NAMESPACE_BOX = Symbol.for('wharfie.module-namespace.v1');

/**
 * Load one local module through a static `import * as` wrapper so JavaScript's
 * dynamic `import()` never invokes an exported `then` function as a promise
 * resolver. Returns a non-thenable box holding the exact module namespace.
 * @param {string | URL} specifierUrl - Absolute `file:` URL (with optional query/fragment).
 * @returns {Promise<Readonly<{ namespace: Record<string, any> }>>} - Non-thenable namespace box.
 */
export async function importModuleNamespace(specifierUrl) {
  const url =
    specifierUrl instanceof URL ? specifierUrl : new URL(specifierUrl);
  if (url.protocol !== 'file:') {
    throw new TypeError(
      `Module namespace import requires a file: URL, received '${url.protocol}'.`,
    );
  }
  const source = `import * as namespace from ${JSON.stringify(url.href)};\nexport const box = Object.freeze({ namespace });\n`;
  const wrapper = await import(
    `data:text/javascript,${encodeURIComponent(source)}`
  );
  return wrapper.box;
}

/**
 * Convert an esbuild-bundled synchronous `require()` result into an ESM-like
 * namespace object without invoking getters or `then`. ESM modules bundled by
 * esbuild already carry `__esModule: true`; CommonJS values expose their
 * `module.exports` under `default` alongside own properties, matching Node's
 * ESM-CJS namespace shape.
 * @param {unknown} mod - Result of bundled `require(...)`.
 * @returns {Record<string, any>} - Normalized module namespace.
 */
export function normalizeRequiredModuleNamespace(mod) {
  if (mod === null || (typeof mod !== 'object' && typeof mod !== 'function')) {
    return Object.freeze({ default: mod });
  }
  const esModuleDescriptor = Object.getOwnPropertyDescriptor(mod, '__esModule');
  if (
    esModuleDescriptor &&
    'value' in esModuleDescriptor &&
    esModuleDescriptor.value === true
  ) {
    return /** @type {Record<string, any>} */ (mod);
  }
  // Bundled import() keeps the prototype, so methods of an exported instance
  // stay callable as if they were named exports.
  /** @type {Record<string, any>} */
  const namespace = Object.create(Object.getPrototypeOf(mod));
  Object.defineProperty(namespace, 'default', {
    enumerable: true,
    value: mod,
  });
  const target = /** @type {Record<string, any>} */ (mod);
  for (const key of Object.getOwnPropertyNames(target)) {
    if (key === 'default') continue;
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    if (descriptor) {
      Object.defineProperty(namespace, key, {
        enumerable: Boolean(descriptor.enumerable),
        get: () => target[key],
      });
    }
  }
  return namespace;
}

/**
 * Wrap a module namespace that exposes a `then` property so passing it across
 * `async`/`await` or `Promise.resolve()` never treats the namespace as a
 * thenable. Other own enumerable exports remain readable through lazy getters,
 * while `unwrapModuleNamespace()` recovers the exact original namespace
 * (including `then`).
 * @param {Record<string, any> | null | undefined} namespace - Loaded module namespace.
 * @returns {Record<string, any> | null | undefined} - Safe non-thenable handle.
 */
export function boxModuleNamespace(namespace) {
  if (
    !namespace ||
    (typeof namespace !== 'object' && typeof namespace !== 'function')
  ) {
    return namespace;
  }
  if (!('then' in namespace)) {
    return namespace;
  }
  /** @type {Record<string, any>} */
  const box = Object.create(null);
  for (const key of Object.keys(namespace)) {
    if (key === 'then') continue;
    Object.defineProperty(box, key, {
      enumerable: true,
      get: () => namespace[key],
    });
  }
  Object.defineProperty(box, MODULE_NAMESPACE_BOX, {
    enumerable: false,
    value: namespace,
  });
  return Object.freeze(box);
}

/**
 * Recover the original module namespace from a handle returned by
 * `boxModuleNamespace()`, passing unboxed objects through unchanged.
 * @param {Record<string, any> | null | undefined} value - Possibly boxed module namespace.
 * @returns {Record<string, any> | null | undefined} - Exact module namespace.
 */
export function unwrapModuleNamespace(value) {
  if (
    value &&
    typeof value === 'object' &&
    Object.prototype.hasOwnProperty.call(value, MODULE_NAMESPACE_BOX)
  ) {
    return /** @type {any} */ (value)[MODULE_NAMESPACE_BOX];
  }
  return value;
}

export default {
  boxModuleNamespace,
  importModuleNamespace,
  normalizeRequiredModuleNamespace,
  unwrapModuleNamespace,
};
