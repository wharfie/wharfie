import { describe, expect, test } from '@jest/globals';

import {
  NATIVE_JSON_MAX_BYTES,
  parseLosslessJson,
  parseNativeJson,
} from '../../src/core/lib/code-execution/native-json.js';

const encode = (/** @type {string} */ text) => new TextEncoder().encode(text);

describe('strict native JSON', () => {
  test.each([
    ['null', null],
    ['[1.0,1e-6,1e2,0,0.1,-2.50]', [1, 0.000001, 100, 0, 0.1, -2.5]],
    ['{"a":{"b":":{}[]"},"c\\"":"\\\\"}', { a: { b: ':{}[]' }, 'c"': '\\' }],
    ['"λ 😀"', 'λ 😀'],
  ])('accepts %s', (text, expected) => {
    expect(parseNativeJson(encode(text))).toStrictEqual(expected);
  });

  test.each([
    ['repeated key', '{"a":1,"a":2}'],
    ['escaped repeated key', '{"a":1,"\\u0061":2}'],
    ['nested repeated key', '[{"a":{"b":1,"b":1}}]'],
    ['unsafe integer', '9007199254740993'],
    ['rounded fraction', '0.12345678901234567890123'],
    ['fraction as C writes it with %.17g', '0.10000000000000001'],
    ['whole number in exponent form', '1e+20'],
    ['overflow', '1e400'],
    ['underflow', '1e-400'],
    ['negative zero', '-0'],
    ['unpaired surrogate', '"\\ud800"'],
    ['unpaired surrogate key', '{"\\udc00":1}'],
    ['two values', '{}{}'],
    ['byte order mark', '\ufeff{}'],
    ['deep nesting', '['.repeat(129) + ']'.repeat(129)],
  ])('rejects a %s without echoing it', (_label, text) => {
    expect(() => parseNativeJson(encode(text), 'Example')).toThrow(
      new TypeError('Example must be one strict UTF-8 JSON value.'),
    );
  });

  test('bounds bytes and rejects invalid UTF-8', () => {
    expect(() => parseNativeJson(new Uint8Array())).toThrow(RangeError);
    expect(() =>
      parseNativeJson(new Uint8Array(NATIVE_JSON_MAX_BYTES + 1).fill(32)),
    ).toThrow(RangeError);
    expect(() => parseNativeJson(Uint8Array.of(0x22, 0xff, 0x22))).toThrow(
      TypeError,
    );
  });
});

describe('lossless caller JSON', () => {
  test.each([
    ['null', null],
    ['[9007199254740991,-9007199254740992]', [2 ** 53 - 1, -(2 ** 53)]],
    ['[18446744073709551616,100000000000000000000]', [2 ** 64, 1e20]],
    ['[1.0,1e-6,1e2,0,0.0,19.99,-2.50]', [1, 0.000001, 100, 0, 0, 19.99, -2.5]],
    ['[1e23,6.02214076e23,5e-324]', [1e23, 6.02214076e23, Number.MIN_VALUE]],
    ['[1700000000.123456]', [1700000000.123456]],
    // C's %.17g writes these for 0.1 and 0.3.
    ['[0.10000000000000001,0.29999999999999999]', [0.1, 0.3]],
    ['{"id":"9007199254740993"}', { id: '9007199254740993' }],
    ['{"a":{"id":1},"b":[{"id":1}]}', { a: { id: 1 }, b: [{ id: 1 }] }],
    ['{"a":":{\\"a\\":1}"}', { a: ':{"a":1}' }],
  ])('accepts %s', (text, expected) => {
    expect(parseLosslessJson(text, 'input')).toStrictEqual(expected);
  });

  test.each([
    ['rounded integer', '{"orderId":9007199254740993}'],
    ['rounded negative integer', '-9007199254740993'],
    ['rounded unsigned 64-bit integer', '18446744073709551615'],
    // JavaScript prints 12345678901234567168 like this.
    ['integer that only looks preserved', '12345678901234567000'],
    ['integer beyond the digits of a double', '100000000000000000000000'],
    ['rounded whole number with a fraction', '9007199254740993.0'],
    ['rounded fraction', '0.12345678901234567890123'],
    ['fraction that is no spelling of its double', '0.30000000000000001'],
    ['timestamp in nanoseconds', '1700000000.123456789'],
    ['overflow', '1e400'],
    ['underflow', '1e-400'],
    ['repeated key', '{"a":1,"a":2}'],
    ['repeated key with equal values', '{"a":1,"a":1}'],
    ['escaped repeated key', '{"a":1,"\\u0061":2}'],
    ['nested repeated key', '[{"a":{"b":1,"b":1}}]'],
    ['repeated key with nested members', '{"a":{"b":1},"a":{"c":2}}'],
  ])('refuses a %s without echoing it', (_label, text) => {
    expect(() => parseLosslessJson(text, 'input')).toThrow(
      new TypeError(
        'Invalid input JSON: it repeats a key or contains a number that would lose precision. Send long numbers as strings.',
      ),
    );
  });

  test('does not echo malformed text', () => {
    for (const text of ['', '{}{}', '{"private":', '01', 'NaN']) {
      expect(() => parseLosslessJson(text, 'input')).toThrow(
        new TypeError('Invalid input JSON.'),
      );
    }
  });

  test('bounds nesting only on request', () => {
    const nested = '['.repeat(129) + ']'.repeat(129);
    expect(JSON.stringify(parseLosslessJson(nested, 'input'))).toBe(nested);
    expect(parseLosslessJson('[[]]', 'input', 2)).toStrictEqual([[]]);
    expect(() => parseLosslessJson('[[[]]]', 'input', 2)).toThrow(
      new TypeError('Invalid input JSON.'),
    );
  });
});
