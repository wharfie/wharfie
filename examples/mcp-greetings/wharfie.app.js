// eslint-disable-next-line import/no-unresolved -- package self-reference
import { defineApp } from '@wharfie/wharfie/app';

const inputSchema = /** @type {const} */ ({
  type: 'object',
  properties: { name: { type: 'string', minLength: 1, maxLength: 80 } },
  required: ['name'],
  additionalProperties: false,
});

export default defineApp({
  id: 'mcp-greetings',
  main: './greetings.js',
  activityModule: './greetings.js',
  activities: { greet: {}, archive: {} },
  workflows: {
    'save-greeting': {
      steps: [
        {
          id: 'save',
          kind: 'activity',
          activity: 'archive',
          input: { kind: 'workflow-input' },
        },
      ],
    },
  },
  mcp: {
    tools: {
      hello: {
        description: 'Return a greeting now.',
        inputSchema,
        activity: 'greet',
      },
      'queue-hello': {
        description: 'Start a durable greeting and return its run receipt.',
        inputSchema,
        workflow: 'save-greeting',
      },
    },
  },
});
