export const NATIVE_JSON_MAX_BYTES = 1024 * 1024;
const MAX_DEPTH = 128;
const LONE_SURROGATE = /\p{Cs}/u;

/**
 * Compare decimal values independently of exponent notation and trailing
 * zeroes. Rust encoders can write 1.0 and 1e-6 where JS writes 1 and
 * 0.000001. Never allocate strings proportional to a supplied exponent.
 * @param {string} token - A JSON number.
 * @returns {string} - Significant digits and base-ten exponent.
 */
function decimal(token) {
  const [mantissa, exponent = '0'] = token.split(/[eE]/);
  const [integer, fraction = ''] = mantissa.split('.');
  const digits = (integer + fraction).replace(/^-?0*/, '');
  if (!digits) return '0';
  let end = digits.length;
  while (digits[end - 1] === '0') end--;
  return `${digits.slice(0, end)}e${Number(exponent) - fraction.length + digits.length - end}`;
}

/**
 * Count object members in the source text and bound its nesting. JSON.parse
 * still owns syntax; this only has to be right for text it accepts.
 * @param {string} text - Candidate JSON text.
 * @param {number} [maxDepth] - Most containers that may enclose a value.
 * @returns {number} - Members written, including repeated keys.
 */
function countMembers(text, maxDepth = MAX_DEPTH) {
  let members = 0;
  let depth = 0;
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (quoted) {
      if (character === '\\') index++;
      else if (character === '"') quoted = false;
    } else if (character === '"') quoted = true;
    else if (character === ':') members++;
    else if (character === '}' || character === ']') depth--;
    else if ((character === '{' || character === '[') && ++depth > maxDepth) {
      throw new RangeError('Nesting limit exceeded.');
    }
  }
  return members;
}

/**
 * Decode one JSON value written by a native program or manifest. JSON.parse
 * alone would silently collapse repeated keys and round numbers, so reject
 * both. Diagnostics name only the boundary, never the private input.
 * @param {Uint8Array} bytes - One bounded UTF-8 JSON value.
 * @param {string} [label] - Public boundary name.
 * @returns {any} - Decoded JSON without duplicate members or lossy values.
 */
export function parseNativeJson(bytes, label = 'Native activity message') {
  if (!bytes.length || bytes.length > NATIVE_JSON_MAX_BYTES) {
    throw new RangeError(
      `${label} must contain 1 to ${NATIVE_JSON_MAX_BYTES} bytes.`,
    );
  }
  try {
    const text = new TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes);
    let members = countMembers(text);
    const parsed = JSON.parse(
      text,
      (key, value, context = /** @type {any} */ ({})) => {
        if (LONE_SURROGATE.test(key)) throw new TypeError('Invalid key.');
        if (typeof value === 'string' && LONE_SURROGATE.test(value)) {
          throw new TypeError('Invalid string.');
        }
        if (
          typeof value === 'number' &&
          (!Number.isFinite(value) ||
            Object.is(value, -0) ||
            (Number.isInteger(value) && !Number.isSafeInteger(value)) ||
            decimal(context.source) !== decimal(String(value)))
        ) {
          throw new TypeError('Invalid number.');
        }
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          members -= Object.keys(value).length;
        }
        return value;
      },
    );
    if (members !== 0) throw new TypeError('Duplicate key.');
    return parsed;
  } catch {
    throw new TypeError(`${label} must be one strict UTF-8 JSON value.`);
  }
}

/**
 * Check that parsing kept a number. A plain integer can be an identity, so it
 * must be exact. With a fraction or exponent, accept any correctly rounded
 * spelling of the double, such as C's %.17g, but no digits that it lacks.
 * @param {string} source - The number as written.
 * @param {number} value - The number as parsed.
 * @returns {boolean} - Whether no written digit was lost.
 */
function keepsNumber(source, value) {
  if (!Number.isFinite(value)) return false;
  // A finite value bounds the length of its integer literal.
  if (/^-?\d+$/.test(source)) return BigInt(source) === BigInt(value);
  const written = decimal(source);
  // toPrecision takes 1 to 100 digits. Zero has no exponent to find.
  const digits = Math.min(Math.max(written.indexOf('e'), 1), 100);
  return (
    written === decimal(String(value)) ||
    written === decimal(value.toPrecision(digits))
  );
}

/**
 * Decode a caller's JSON for a durable request. JSON.parse alone would keep
 * the last of several equal keys and round long numbers, so that different
 * requests become the same one. Refuse both. The native protocol's other
 * limits don't apply here. Diagnostics never contain the input.
 * @param {string} text - One JSON value.
 * @param {string} label - Public name of the value.
 * @param {number} [maxDepth] - Most containers that may enclose a value.
 * @returns {any} - Decoded JSON without duplicate members or lossy numbers.
 */
export function parseLosslessJson(text, label, maxDepth = Infinity) {
  let members = 0;
  let exact = true;
  let parsed;
  try {
    members = countMembers(text, maxDepth);
    parsed = JSON.parse(
      text,
      (_key, value, context = /** @type {any} */ ({})) => {
        if (typeof value === 'number') {
          if (!keepsNumber(context.source, value)) exact = false;
        } else if (
          value &&
          typeof value === 'object' &&
          !Array.isArray(value)
        ) {
          members -= Object.keys(value).length;
        }
        return value;
      },
    );
  } catch {
    throw new TypeError(`Invalid ${label} JSON.`);
  }
  if (!exact || members !== 0) {
    throw new TypeError(
      `Invalid ${label} JSON: it repeats a key or contains a number that would lose precision. Send long numbers as strings.`,
    );
  }
  return parsed;
}
