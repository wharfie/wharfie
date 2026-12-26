import { Ajv2020 } from 'ajv/dist/2020.js';

// Revision checks validate independent manifest clones on every invocation.
// Cache by value, bounded to one full tool set. Compile in isolation so $id
// and $ref cannot resolve against another tool or a previously loaded app.
/** @type {Map<string, import('ajv').ValidateFunction>} */
const validators = new Map();

/**
 * Compile a synchronous, self-contained tool schema without coercing arguments.
 * @param {Record<string, any>} schema - JSON from the manifest.
 * @param {string} label - Manifest field path.
 * @returns {import('ajv').ValidateFunction} - Argument validator.
 */
export function compileMcpInputSchema(schema, label) {
  if (schema.type !== 'object' || schema.$async !== undefined) {
    throw new TypeError(`${label} must be a synchronous object schema.`);
  }
  const key = JSON.stringify(schema);
  const cached = validators.get(key);
  if (cached) return cached;
  try {
    const validator = new Ajv2020({
      strict: true,
      ownProperties: true,
      logger: false,
    }).compile(schema);
    if (validators.size >= 64) validators.clear();
    validators.set(key, validator);
    return validator;
  } catch (cause) {
    throw new TypeError(
      `${label} must be a valid JSON Schema 2020-12 object.`,
      {
        cause,
      },
    );
  }
}
