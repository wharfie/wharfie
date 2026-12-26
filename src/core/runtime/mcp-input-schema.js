import { Ajv2020 } from 'ajv/dist/2020.js';

import { sortCanonicalJsonValue } from './canonical-order.js';
import { cloneBoundedJsonObject } from './json-value.js';

export const MCP_INPUT_SCHEMA_MAX_BYTES = 64 * 1024;
export const MCP_INPUT_SCHEMA_CACHE_MAX_ENTRIES = 64;

/**
 * @typedef {((data: unknown) => boolean) & { errors: import('ajv').ErrorObject[] | null }} McpInputSchemaValidator
 */

// Revision checks validate independent manifest clones on every invocation.
// Cache by canonical value with LRU eviction, bounded to one full tool set.
// Compile in isolation so $id and $ref cannot resolve against another tool or
// a previously loaded app.
/** @type {Map<string, import('ajv').ValidateFunction>} */
const validators = new Map();

/**
 * Ajv retains object-valued const/enum entries by reference but skips
 * __proto__ property definitions. Never advertise a rule it won't enforce.
 * @param {any} value - Cloned JSON value.
 * @param {string} label - Manifest field path.
 * @returns {void}
 */
function freezeSchema(value, label) {
  if (value === null || typeof value !== 'object') return;
  if (Object.hasOwn(value, '__proto__')) {
    throw new TypeError(
      `${label} must not contain the reserved key __proto__.`,
    );
  }
  for (const child of Object.values(value)) freezeSchema(child, label);
  Object.freeze(value);
}

/**
 * Return a per-caller validator facade so callers cannot mutate cached
 * functions, share mutable `.errors` state, or retain input paths in cache.
 * @param {import('ajv').ValidateFunction} validator - Compiled Ajv validator.
 * @returns {McpInputSchemaValidator} - Isolated synchronous validator.
 */
function wrapValidator(validator) {
  /**
   * @param {unknown} data - Candidate tool arguments.
   * @returns {boolean} - Whether data matches the schema.
   */
  const validate = (data) => {
    validate.errors = null;
    try {
      const valid = validator(data) === true;
      validate.errors = validator.errors ?? null;
      return valid;
    } finally {
      validator.errors = null;
    }
  };
  validate.errors = /** @type {import('ajv').ErrorObject[] | null} */ (null);
  return validate;
}

/**
 * Compile a synchronous, self-contained tool schema without coercing arguments.
 * @param {unknown} schema - JSON from the manifest.
 * @param {string} [label] - Manifest field path.
 * @returns {McpInputSchemaValidator} - Argument validator.
 */
export function compileMcpInputSchema(schema, label = 'inputSchema') {
  const cloned = cloneBoundedJsonObject(
    schema,
    MCP_INPUT_SCHEMA_MAX_BYTES,
    label,
  );
  if (cloned.type !== 'object' || Object.hasOwn(cloned, '$async')) {
    throw new TypeError(`${label} must be a synchronous object schema.`);
  }
  const key = JSON.stringify(sortCanonicalJsonValue(cloned));
  const cached = validators.get(key);
  if (cached) {
    validators.delete(key);
    validators.set(key, cached);
    return wrapValidator(cached);
  }
  freezeSchema(cloned, label);
  let validator;
  try {
    validator = new Ajv2020({
      strict: true,
      ownProperties: true,
      coerceTypes: false,
      removeAdditional: false,
      useDefaults: false,
      allErrors: false,
      logger: false,
    }).compile(cloned);
  } catch (cause) {
    throw new TypeError(
      `${label} must be a valid JSON Schema 2020-12 object.`,
      { cause },
    );
  }
  if ('$async' in validator && validator.$async) {
    throw new TypeError(`${label} must be a synchronous object schema.`);
  }
  if (validators.size >= MCP_INPUT_SCHEMA_CACHE_MAX_ENTRIES) {
    const oldestKey = validators.keys().next().value;
    if (oldestKey !== undefined) validators.delete(oldestKey);
  }
  validators.set(key, validator);
  return wrapValidator(validator);
}
