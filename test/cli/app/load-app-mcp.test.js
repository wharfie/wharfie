/* eslint-env jest */

import { fileURLToPath } from 'node:url';

import { defineApp } from '../../../src/app.js';
import { compileApplicationRevision } from '../../../src/cli/app/compile-application-revision.js';
import { loadApp } from '../../../src/cli/app/load-app.js';
import {
  MCP_DEFINITIONS_MAX_BYTES,
  MCP_MAX_TOOLS,
  validateAppManifest,
} from '../../../src/core/runtime/app-manifest.js';
import {
  createApplicationRevision,
  validateApplicationRevision,
} from '../../../src/core/runtime/application-revision.js';
import { sortCanonicalJsonValue } from '../../../src/core/runtime/canonical-order.js';
import {
  MCP_INPUT_SCHEMA_CACHE_MAX_ENTRIES,
  MCP_INPUT_SCHEMA_MAX_BYTES,
  compileMcpInputSchema,
} from '../../../src/core/runtime/mcp-input-schema.js';
import { createIsolatedAuthoredAppFixture } from '../../helpers/isolated-authored-app.js';

const exampleDir = fileURLToPath(
  new URL('../../../examples/mcp-greetings', import.meta.url),
);
const { manifest } = await loadApp({ dir: exampleDir });
const { hello } = manifest.mcp.tools;

describe('MCP tool declarations', () => {
  it('binds the public schema and target to the immutable logical revision', async () => {
    const fixture = createIsolatedAuthoredAppFixture(exampleDir, {
      prefix: 'wharfie-mcp-greetings-',
    });
    let revision;
    try {
      const loaded = await loadApp({ dir: fixture.appDir });
      revision = await compileApplicationRevision({
        appDir: fixture.appDir,
        manifest: loaded.manifest,
      });
    } finally {
      fixture.cleanup();
    }
    expect(revision.contract.mcp.tools).toEqual({
      hello: {
        activity: 'greet',
        description: 'Return a greeting now.',
        inputSchema: {
          type: 'object',
          properties: { name: { type: 'string', minLength: 1, maxLength: 80 } },
          required: ['name'],
          additionalProperties: false,
        },
      },
      'queue-hello': expect.objectContaining({ workflow: 'save-greeting' }),
    });
    expect(Object.isFrozen(revision.contract.mcp)).toBe(true);
    expect(Object.isFrozen(revision.contract.mcp.tools.hello.inputSchema)).toBe(
      true,
    );
    expect(
      validateApplicationRevision(structuredClone(revision)).revisionId,
    ).toBe(revision.revisionId);

    for (const mutate of [
      (/** @type {any} */ contract) => {
        contract.mcp.tools.hello.activity = 'archive';
      },
      (/** @type {any} */ contract) => {
        delete contract.mcp.tools.hello.activity;
        contract.mcp.tools.hello.workflow = 'save-greeting';
      },
      (/** @type {any} */ contract) => {
        contract.mcp.tools.hello.inputSchema = { type: 'object' };
      },
      (/** @type {any} */ contract) => {
        contract.mcp.tools.hello.description = 'A different description.';
      },
      (/** @type {any} */ contract) => {
        contract.mcp.tools.hi = contract.mcp.tools.hello;
        delete contract.mcp.tools.hello;
      },
      (/** @type {any} */ contract) => {
        delete contract.mcp;
      },
    ]) {
      const contract = structuredClone(manifest);
      mutate(contract);
      const changed = createApplicationRevision({
        contract,
        inputs: revision.inputs,
      });
      expect(changed.revisionId).not.toBe(revision.revisionId);
    }
  });

  it('canonicalizes tool key order, allows workflow-only tools, and preserves apps without mcp', () => {
    const unordered = validateAppManifest({
      ...manifest,
      mcp: {
        tools: {
          'z-tool': manifest.mcp.tools['queue-hello'],
          'a-tool': manifest.mcp.tools.hello,
        },
      },
    });
    expect(Object.keys(unordered.mcp.tools)).toEqual(['a-tool', 'z-tool']);

    const workflowOnly = validateAppManifest({
      schemaVersion: 4,
      app: { id: 'workflow-only-mcp' },
      cli: { entrypoint: { kind: 'node', path: 'cli.js', export: 'main' } },
      workflows: {
        wait: { steps: [{ id: 'ready', kind: 'signal' }] },
      },
      mcp: {
        tools: {
          queue: {
            description: 'Start signal workflow.',
            inputSchema: { type: 'object', additionalProperties: false },
            workflow: 'wait',
          },
        },
      },
    });
    expect(workflowOnly.mcp.tools.queue.workflow).toBe('wait');

    const plainShorthand = defineApp({
      id: 'plain-cli',
      main: './cli.js',
    });
    expect(Object.hasOwn(plainShorthand, 'mcp')).toBe(false);

    const mcpShorthand = defineApp({
      id: 'mcp-shorthand',
      main: './cli.js',
      activityModule: './activities.js',
      activities: { greet: {} },
      mcp: { tools: { hello } },
    });
    expect(mcpShorthand.mcp).toEqual({ tools: { hello } });
  });

  it('enforces tool count and encoded size bounds', () => {
    const maxTools = Object.fromEntries(
      Array.from({ length: MCP_MAX_TOOLS }, (_, index) => [
        `tool-${index}`,
        hello,
      ]),
    );
    expect(
      Object.keys(
        validateAppManifest({ ...manifest, mcp: { tools: maxTools } }).mcp
          .tools,
      ),
    ).toHaveLength(MCP_MAX_TOOLS);

    const tooManyTools = { ...maxTools, 'tool-extra': hello };
    expect(() =>
      validateAppManifest({ ...manifest, mcp: { tools: tooManyTools } }),
    ).toThrow(/between 1 and 64/);

    const oversizedSchema = {
      type: 'object',
      description: 'a'.repeat(MCP_INPUT_SCHEMA_MAX_BYTES),
    };
    expect(() =>
      validateAppManifest({
        ...manifest,
        mcp: { tools: { hello: { ...hello, inputSchema: oversizedSchema } } },
      }),
    ).toThrow(RangeError);

    const largeDescription = 'd'.repeat(30_000);
    const oversizedMcp = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [
        `tool-${index}`,
        { ...hello, description: largeDescription },
      ]),
    );
    expect(
      Buffer.byteLength(JSON.stringify({ tools: oversizedMcp }), 'utf8'),
    ).toBeGreaterThan(MCP_DEFINITIONS_MAX_BYTES);
    expect(() =>
      validateAppManifest({ ...manifest, mcp: { tools: oversizedMcp } }),
    ).toThrow(RangeError);
  });

  it('validates schema shape before secret checks and still rejects inline secrets', () => {
    expect(() =>
      validateAppManifest({
        ...manifest,
        mcp: { tools: { hello }, auth: 'none' },
      }),
    ).toThrow(/mcp\.auth is not supported by schemaVersion 4/);

    expect(() =>
      validateAppManifest({
        ...manifest,
        mcp: { tools: { hello: { ...hello, token: 'not-portable' } } },
      }),
    ).toThrow(/mcp\.tools\.hello\.token is not supported by schemaVersion 4/);

    const secret = 'mcp-secret-sentinel-do-not-leak';
    for (const badTool of [
      { ...hello, description: `Bearer ${secret}` },
      {
        ...hello,
        inputSchema: {
          type: 'object',
          properties: {
            url: {
              type: 'string',
              default: `https://user:${secret}@example.invalid/db`,
            },
          },
        },
      },
    ]) {
      let caught;
      try {
        validateAppManifest({
          ...manifest,
          mcp: { tools: { hello: badTool } },
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(String(caught)).toMatch(/inspectable manifest/);
      expect(String(caught)).not.toContain(secret);
    }
  });

  it.each([
    [null, /mcp must be a plain object/],
    [{}, /tools must be a plain object/],
    [{ tools: {} }, /between 1 and 64/],
    [{ tools: { hello }, transport: 'http' }, /transport is not supported/],
    [{ tools: { 'bad name': hello } }, /logical ID/i],
  ])('rejects invalid tool sets: %j', (mcp, reason) => {
    expect(() => validateAppManifest({ ...manifest, mcp })).toThrow(reason);
  });

  it.each([
    [{ ...hello, description: ' ' }, /description/],
    [{ ...hello, description: ' leading' }, /description/],
    [{ ...hello, command: 'logs' }, /command is not supported/],
    [{ ...hello, workflow: 'save-greeting' }, /exactly one/],
    [
      { description: 'No target', inputSchema: hello.inputSchema },
      /exactly one/,
    ],
    [{ ...hello, activity: 'constructor' }, /declared activity/],
    [
      {
        description: 'Missing',
        inputSchema: hello.inputSchema,
        workflow: 'other',
      },
      /declared workflow/,
    ],
    [{ ...hello, inputSchema: null }, /inputSchema must be a plain object/],
    [{ ...hello, inputSchema: { type: 'string' } }, /object schema/],
    [{ ...hello, inputSchema: { type: ['object', 'null'] } }, /object schema/],
    [
      {
        ...hello,
        inputSchema: {
          type: 'object',
          properties: { ['__proto__']: { type: 'string' } },
        },
      },
      /reserved key __proto__/,
    ],
    [
      { ...hello, inputSchema: { type: 'object', required: true } },
      /valid JSON Schema/,
    ],
    [
      { ...hello, inputSchema: { type: 'object', $async: true } },
      /synchronous/,
    ],
    [
      { ...hello, inputSchema: { type: 'object', $async: false } },
      /synchronous/,
    ],
    [
      {
        ...hello,
        inputSchema: {
          type: 'object',
          properties: { name: { type: 'string', $async: true } },
        },
      },
      /valid JSON Schema/,
    ],
    [
      {
        ...hello,
        inputSchema: {
          type: 'object',
          properties: { email: { type: 'string', format: 'email' } },
        },
      },
      /valid JSON Schema/,
    ],
    [
      {
        ...hello,
        inputSchema: {
          type: 'object',
          properties: { name: { type: 'string', pattern: '[' } },
        },
      },
      /valid JSON Schema/,
    ],
    [
      {
        ...hello,
        inputSchema: { type: 'object', $ref: 'https://example.org/missing' },
      },
      /valid JSON Schema/,
    ],
  ])('rejects invalid tool declarations: %j', (tool, reason) => {
    const mcp = { tools: { hello: tool } };
    expect(() => validateAppManifest({ ...manifest, mcp })).toThrow(reason);
  });
});

describe('MCP input schema compilation and caching', () => {
  it.each([
    'constructor',
    '#/constructor',
    '#/$defs/constructor',
    '#/required/map',
    '#/properties',
    '#/properties/title/minLength',
    '#/deprecated',
    '#/const',
  ])('rejects references outside declared schema positions: %s', ($ref) => {
    expect(() =>
      compileMcpInputSchema({
        type: 'object',
        $defs: {},
        properties: {
          title: { type: 'string', minLength: 1 },
          input: { $ref },
        },
        required: ['title'],
        deprecated: true,
        const: {},
      }),
    ).toThrow(/valid JSON Schema/);
  });

  it.each([
    { $ref: '#' },
    { allOf: [{ $ref: '#' }] },
    { dependentSchemas: { a: { $ref: '#' } } },
    { $defs: { loop: { anyOf: [{ $ref: '#/$defs/loop' }] } } },
    { $dynamicAnchor: 'loop', $dynamicRef: '#loop' },
    { $defs: { other: { $id: 'other', type: 'string' } } },
    { $defs: { unused: { $async: true } } },
    { properties: { x: { $async: false } } },
  ])(
    'rejects non-local, asynchronous or non-descending schemas: %j',
    (schema) => {
      expect(() =>
        compileMcpInputSchema({ type: 'object', ...schema }),
      ).toThrow(/valid JSON Schema/);
    },
  );

  it('resolves recursive local pointers without treating property names as keywords', () => {
    const validate = compileMcpInputSchema({
      type: 'object',
      $defs: {
        'a/b': { type: 'integer' },
        constructor: { type: 'string' },
        forbidden: false,
      },
      properties: {
        child: { $ref: '#' },
        $ref: { $ref: '#/$defs/constructor' },
        $async: { $ref: '#/$defs/a~1b' },
        blocked: { $ref: '#/$defs/forbidden' },
      },
      additionalProperties: false,
    });
    expect(validate({ child: { $ref: 'literal', $async: 1 } })).toBe(true);
    expect(validate({ child: { $ref: 1 } })).toBe(false);
    expect(validate({ child: { $async: '1' } })).toBe(false);
    expect(validate({ blocked: 1 })).toBe(false);
  });

  it('validates without coercion, mutation, or prototype lookup', () => {
    const validate = compileMcpInputSchema(
      {
        type: 'object',
        properties: {
          count: { type: 'integer' },
          flag: { type: 'boolean', default: true },
          constructor: { type: 'string' },
        },
        required: ['count', 'constructor'],
        additionalProperties: false,
      },
      'test.inputSchema',
    );

    expect(validate(null)).toBe(false);
    expect(validate([])).toBe(false);
    expect(validate('object')).toBe(false);
    expect(validate({ count: '3', constructor: 'ok' })).toBe(false);
    expect(validate({ count: 3, flag: 'true', constructor: 'ok' })).toBe(false);
    // Inherited Object.prototype.constructor must not satisfy required.
    expect(validate({ count: 3 })).toBe(false);

    const validInput = { count: 3, constructor: 'ok' };
    expect(validate(validInput)).toBe(true);
    expect(validate.errors).toBeNull();
    // default keyword must not mutate input.
    expect(Object.hasOwn(validInput, 'flag')).toBe(false);

    const withOwnProto = JSON.parse(
      '{"count":3,"constructor":"ok","__proto__":{"admin":true}}',
    );
    expect(validate(withOwnProto)).toBe(false);
  });

  it('prevents cache poisoning from caller or manifest mutation', () => {
    const schema = {
      type: 'object',
      properties: {
        fixed: { const: { mode: 'safe' } },
        choice: { enum: [{ tag: 'alpha' }] },
      },
      required: ['fixed', 'choice'],
      additionalProperties: false,
    };
    const original = structuredClone(schema);
    const validatedManifest = validateAppManifest({
      ...manifest,
      mcp: {
        tools: {
          hello: { ...hello, inputSchema: schema },
        },
      },
    });
    const first = compileMcpInputSchema(schema, 'first.inputSchema');

    // Mutate both the caller's schema and the validated manifest clone.
    schema.properties.fixed.const.mode = 'poisoned';
    schema.properties.choice.enum[0].tag = 'poisoned';
    validatedManifest.mcp.tools.hello.inputSchema.properties.fixed.const.mode =
      'poisoned';
    validatedManifest.mcp.tools.hello.inputSchema.properties.choice.enum[0].tag =
      'poisoned';

    const second = compileMcpInputSchema(original, 'second.inputSchema');

    for (const validator of [first, second]) {
      expect(
        validator({ fixed: { mode: 'safe' }, choice: { tag: 'alpha' } }),
      ).toBe(true);
      expect(
        validator({ fixed: { mode: 'poisoned' }, choice: { tag: 'poisoned' } }),
      ).toBe(false);
    }
  });

  it('matches const/enum objects on a cold cache with a canonical revision schema', () => {
    // Compiling an entire revision would pre-warm the cache with ordinary
    // objects before the null-prototype version reached the validator.
    const contractSchema = sortCanonicalJsonValue({
      type: 'object',
      properties: {
        fixed: { const: { nested: [1, 2] } },
        choice: { enum: [{ kind: 'ok' }] },
      },
      required: ['fixed', 'choice'],
      additionalProperties: false,
    });
    expect(Object.getPrototypeOf(contractSchema.properties.fixed.const)).toBe(
      null,
    );
    const validate = compileMcpInputSchema(
      contractSchema,
      'revision.contract.mcp.tools.hello.inputSchema',
    );
    expect(
      validate({ fixed: { nested: [1, 2] }, choice: { kind: 'ok' } }),
    ).toBe(true);
    expect(
      validate({ fixed: { nested: [1, 3] }, choice: { kind: 'ok' } }),
    ).toBe(false);
  });

  it('isolates per-caller error state, $id scope, and bounded LRU eviction', () => {
    const schemaA = {
      type: 'object',
      required: ['name'],
      properties: { name: { type: 'string' } },
      additionalProperties: false,
    };
    const schemaB = {
      additionalProperties: false,
      properties: { name: { type: 'string' } },
      required: ['name'],
      type: 'object',
    };
    const v1 = compileMcpInputSchema(schemaA, 'a.inputSchema');
    const v2 = compileMcpInputSchema(schemaB, 'b.inputSchema');

    expect(v1({ name: 42 })).toBe(false);
    expect(v1.errors?.[0]?.instancePath).toBe('/name');
    expect(v2({ name: 'Ada' })).toBe(true);
    expect(v2.errors).toBeNull();
    // v2 succeeding must not clobber v1's errors.
    expect(v1.errors?.[0]?.instancePath).toBe('/name');

    // $id declared in one tool must not be resolvable by another tool.
    const withId = compileMcpInputSchema(
      {
        $id: 'https://example.invalid/isolated-tool-schema',
        type: 'object',
        $defs: { label: { type: 'string', minLength: 1 } },
        properties: { label: { $ref: '#/$defs/label' } },
        required: ['label'],
      },
      'with-id.inputSchema',
    );
    expect(withId({ label: 'ok' })).toBe(true);
    expect(() =>
      compileMcpInputSchema(
        {
          type: 'object',
          properties: {
            label: {
              $ref: 'https://example.invalid/isolated-tool-schema#/$defs/label',
            },
          },
        },
        'cross-ref.inputSchema',
      ),
    ).toThrow(/valid JSON Schema/);

    // Exceeding the bounded cache capacity evicts safely without breaking validation.
    for (let i = 0; i < MCP_INPUT_SCHEMA_CACHE_MAX_ENTRIES + 8; i += 1) {
      const v = compileMcpInputSchema(
        {
          type: 'object',
          properties: { [`field_${i}`]: { type: 'integer', const: i } },
          required: [`field_${i}`],
          additionalProperties: false,
        },
        `lru-${i}.inputSchema`,
      );
      expect(v({ [`field_${i}`]: i })).toBe(true);
      expect(v({ [`field_${i}`]: i + 1 })).toBe(false);
    }
  });
});
