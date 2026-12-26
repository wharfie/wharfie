/* eslint-env jest */

import { fileURLToPath } from 'node:url';

import { compileApplicationRevision } from '../../../src/cli/app/compile-application-revision.js';
import { loadApp } from '../../../src/cli/app/load-app.js';
import { validateAppManifest } from '../../../src/core/runtime/app-manifest.js';
import { createApplicationRevision } from '../../../src/core/runtime/application-revision.js';

const dir = fileURLToPath(
  new URL('../../../examples/mcp-greetings', import.meta.url),
);
const { manifest } = await loadApp({ dir });
const { hello } = manifest.mcp.tools;

describe('MCP tool declarations', () => {
  it('binds the public schema and target to the logical revision', async () => {
    const revision = await compileApplicationRevision({
      appDir: dir,
      manifest,
    });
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
    for (const change of [
      { activity: 'archive' },
      { inputSchema: { type: 'object' } },
      { description: 'A different description.' },
    ]) {
      const contract = structuredClone(manifest);
      Object.assign(contract.mcp.tools.hello, change);
      const changed = createApplicationRevision({
        contract,
        inputs: revision.inputs,
      });
      expect(changed.revisionId).not.toBe(revision.revisionId);
    }
  });

  it.each([
    [{}, /tools must be a plain object/],
    [{ tools: {} }, /between 1 and 64/],
    [{ tools: { hello }, transport: 'http' }, /transport is not supported/],
    [{ tools: { 'bad name': hello } }, /logical ID/i],
  ])('rejects invalid tool sets: %j', (mcp, reason) => {
    expect(() => validateAppManifest({ ...manifest, mcp })).toThrow(reason);
  });

  it.each([
    [{ ...hello, description: ' ' }, /description/],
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
    [{ ...hello, inputSchema: { type: 'string' } }, /object schema/],
    [
      { ...hello, inputSchema: { type: 'object', required: true } },
      /valid JSON Schema/,
    ],
    [
      { ...hello, inputSchema: { type: 'object', $async: true } },
      /synchronous/,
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
