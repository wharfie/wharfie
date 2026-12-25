import { describe, expect, test } from '@jest/globals';

import {
  NATIVE_JSON_MAX_BYTES,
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
