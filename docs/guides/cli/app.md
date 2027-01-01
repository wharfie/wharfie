# Create an app

[CLI and runtime reference](../cli-reference.md) · Node host

With the [builder](../installation.md) in an existing ESM npm project, run:

```text
wharfie app init [--entry <file>] [--id <id>] [--durable <export>] [--print]
```

It uses the sole npm bin and package name by default. `--print` previews source
even when a manifest exists. A CLI module that imports npm packages needs
[declared package inputs](package.md#prepare-package-inputs). See
[Bring an existing CLI](../existing-cli.md) for the supported export and startup
shapes and the path to a one-step workflow.

Create an ordinary module with a named `main` export:

```js
export function main(argv = process.argv) {
  process.stdout.write(`Hello, ${argv[2] || 'world'}!\n`);
}
```

Then point a `wharfie.app.js` manifest at it:

```js
import { defineApp } from '@wharfie/wharfie/app';

export default defineApp({
  id: 'hello-world',
  main: './hello.js',
});
```

That is the complete beginner-facing manifest. `defineApp()` expands the
mechanical boilerplate into the strict v4 contract, while unknown or malformed
fields still fail closed. Wharfie does not require a generated project tree.
See [Application Structure](../application-structure.md) for the minimal layout.
The `@wharfie/wharfie/app` subpath ships TypeScript declarations for this
helper and the activity invocation API.

Activity definitions do not accept `environmentVariables`. Current local
execution has no per-activity environment boundary, and portable artifacts must
not embed per-activity environment values in manifests. Supply runtime
configuration to the process environment until Wharfie has first-class portable
configuration and secret references.

When the application needs named activities, workflows, schedules, or
cross-target packaging, use the expanded v4 shape. Every Node entrypoint then
declares its export explicitly:

```js
import { defineApp } from '@wharfie/wharfie/app';

export default defineApp({
  schemaVersion: 4,
  app: { id: 'my-app' },
  cli: {
    entrypoint: {
      kind: 'node',
      path: './src/cli.ts',
      export: 'launch',
    },
  },
  activities: {
    greet: {
      entrypoint: {
        kind: 'node',
        path: './src/activities/greet.ts',
        export: 'greet',
      },
    },
  },
  workflows: {
    greet: {
      steps: [
        {
          id: 'greet',
          kind: 'activity',
          activity: 'greet',
          input: { kind: 'workflow-input' },
        },
      ],
    },
  },
  schedules: {
    hourly: {
      cron: '0 * * * *',
      workflow: 'greet',
      input: { name: 'scheduled user' },
      missed: 'latest',
      overlap: 'allow',
    },
  },
});
```

The v4 manifest keeps `workflows` and `schedules` optional so an ordinary CLI
can become durable progressively; either map must be nonempty when declared. A
CLI may also declare exact `durable: { workflow, export }` fields beside its
entrypoint. That named CLI-module export receives frozen application arguments
and purely projects them into JSON input for the declared default workflow;
`wharfie ops start --dir <app> -- <application-args>` uses it without requiring
a workflow ID or handwritten JSON. Explicit `--workflow` and `--input` remain
available as an expert bypass and cannot be combined with application
arguments.

A workflow contains one to 64 ordered `activity`, `timer`, or `signal` steps.
Activity input is exactly the workflow input, a JSON literal, or one named
earlier step's output. A schedule names one workflow in the same immutable
revision, carries static JSON input, and uses a canonical five-field cron
expression (UTC unless `timeZone` is set). Use `missed: 'latest'` and either `overlap: 'allow'` or
`overlap: 'coalesce'`. Each cron field is only `*` or a strictly ascending
comma-separated numeric set; ranges, steps, names, macros, seconds, inline zones,
and Sunday alias `7` are rejected. A manifest may declare at most 128 schedules
in 1 MiB, each static input is limited to 256 KiB, and the resident fails closed
instead of partially evaluating a catch-up window longer than 527,040 minutes
(366 days). The source and packaged residents observe schedules while
executing physical work serially; each due occurrence advances its cursor and
admits its ordinary workflow run atomically. Branches and managed-effect
workflow successors remain unsupported. See
[calendar and login behavior](../application-structure.md#choose-a-calendar-and-login-behavior)
for the exact shape, daylight-saving rules and opt-in macOS `runAtLogin`.

The application ID, activity keys, and other logical IDs use lowercase kebab
case: `^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$`, with at most 63 ASCII bytes. Wharfie
rejects whitespace, uppercase letters, underscores, dots, and leading digits;
it never trims or case-folds an ID.

An activity export has the `(input, runtime)` ABI. `input` is the strict JSON
value supplied by its caller; `runtime.caller.metadata` is separate trusted
caller metadata; and `runtime.invocation` identifies the immutable revision,
run, invocation, physical attempt, and fencing token. Activity code should use
`runtime.logger` for structured logs. `runtime.signal` receives host
cancellation and deadline interruption through the framed worker attempt
transport. The currently shipped source/SEA invocation API does not expose an
interactive caller-cancellation control yet. The initial Activity Protocol v1
execution path always supplies `runtime.effects`. Foreground durable `ops run`
hosts fulfill Wharfie's finite managed-effect catalog, currently the
`application-state` / `put-if-absent` request. Ephemeral `invokeActivity` hosts
do not open application state: `runtime.effects.request(...)` rejects with the
catchable error name `ActivityEffectUnavailableError` and code
`effect-handler-unavailable`. Durable `ops run` handles process-signal
[cancellation separately](recovery.md#cancel-a-run). The app schema rejects
application- and activity-level `resources`; a caller-metadata property with
that name is ordinary inert JSON.

```ts
import type { ActivityHandler } from '@wharfie/wharfie/app';

type Greeting = { name: string };
type GreetingResult = { message: string };
type CallerMetadata = { requestId: string };

export const greet: ActivityHandler<
  Greeting,
  GreetingResult,
  CallerMetadata
> = async (input, runtime) => {
  runtime.logger.info('Greeting requested', {
    requestId: runtime.caller.metadata.requestId,
    invocationId: runtime.invocation.invocationId,
  });
  return { message: `Hello, ${input.name}!` };
};
```

From the developer-owned CLI, invoke the same named activity locally and in the
packaged executable:

```ts
import { invokeActivity } from '@wharfie/wharfie/app';
import { randomUUID } from 'node:crypto';

export async function launch(argv: string[] = process.argv) {
  const result = await invokeActivity<
    { message: string },
    { name: string },
    { requestId: string }
  >('greet', {
    input: { name: argv[2] ?? 'world' },
    callerMetadata: { requestId: randomUUID() },
    deadlineUnixMs: Date.now() + 30_000,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
```

`input` and `callerMetadata` must be JSON values (with metadata specifically a
JSON object). `deadlineUnixMs`, when supplied, is a positive safe Unix epoch
millisecond value. The former `event` and `context` option names are not part
of the current activity API.

## Inspect the app manifest

Pass the directory containing `wharfie.app.js`:

```bash
wharfie app manifest ./path/to/app
```
