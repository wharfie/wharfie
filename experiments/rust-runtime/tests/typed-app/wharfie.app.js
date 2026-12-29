// No durable CLI mapping: workflows must be addressable by name.
export default {
  schemaVersion: 4,
  app: { id: 'typed-workflows' },
  cli: {
    entrypoint: { kind: 'node', path: './handlers.ts', export: 'help' },
  },
  activities: {
    echo: {
      entrypoint: { kind: 'node', path: './handlers.ts', export: 'echoValue' },
    },
    nested: {
      entrypoint: { kind: 'node', path: './handlers.ts', export: 'nested' },
    },
    hold: {
      entrypoint: { kind: 'node', path: './handlers.ts', export: 'hold' },
    },
    save: {
      entrypoint: { kind: 'node', path: './handlers.ts', export: 'save' },
    },
    'held-save': {
      entrypoint: { kind: 'node', path: './handlers.ts', export: 'heldSave' },
    },
    'styled-save': {
      entrypoint: { kind: 'node', path: './handlers.ts', export: 'styledSave' },
    },
    'fail-loudly': {
      entrypoint: { kind: 'node', path: './handlers.ts', export: 'failLoudly' },
    },
  },
  workflows: {
    fixed: {
      steps: [
        {
          id: 'literal',
          kind: 'activity',
          activity: 'echo',
          input: { kind: 'literal', value: ['fixed', false, null] },
        },
      ],
    },
    elapsed: {
      steps: [
        { id: 'delay', kind: 'timer', delayMs: 10 },
        {
          id: 'observation',
          kind: 'activity',
          activity: 'echo',
          input: { kind: 'step-output', step: 'delay' },
        },
      ],
    },
    gated: {
      steps: [
        {
          id: 'gate',
          kind: 'activity',
          activity: 'hold',
          input: { kind: 'workflow-input' },
        },
      ],
    },
    failing: {
      steps: [
        {
          id: 'fail',
          kind: 'activity',
          activity: 'fail-loudly',
          input: { kind: 'workflow-input' },
        },
      ],
    },
    approval: {
      steps: [{ id: 'approve', kind: 'signal' }],
    },
    'without-effects': {
      steps: [
        {
          id: 'write',
          kind: 'activity',
          activity: 'save',
          input: { kind: 'workflow-input' },
        },
      ],
    },
  },
};
