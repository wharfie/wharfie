# Bring an existing CLI to Wharfie

`wharfie app init` adds one file, `wharfie.app.js`, to an existing ESM npm
project. Package your CLI first. When you have a unit of work that can run
unattended, opt it into a workflow and try it locally before installing a service.

## Use the development builder

This command is in the development checkout, not the published v0.0.17
preview. Use Node 24.13.1 on macOS or glibc Linux. With the
[contributor toolchain](../../contributing/contributing.md), pack this checkout
and install it in your CLI project. In one shell:

```sh
# From the Wharfie checkout:
pkgdir=$(mktemp -d)
tarball=$(npm pack --silent --ignore-scripts --pack-destination "$pkgdir")

# Change this path to your existing project:
cd /path/to/my-cli
npm install --save-dev --ignore-scripts "$pkgdir/$tarball"
wharfie=./node_modules/.bin/wharfie
```

This local install records a file dependency. Keep the tarball available for
reinstalls and review the npm changes before sharing your project.

## Package your CLI

Use a package with `"type": "module"` and a source module that directly
exports `main(argv)`. That module and everything it imports can use only
local files and Node built-ins. To include npm packages such as `commander`,
or SQL and template files, [declare them as package inputs](package-inputs.md).

For example, here is `src/cli.ts` for a label printer:

```ts
export function main(argv = process.argv) {
  process.stdout.write(`Label: ${argv.slice(2).join(' ')}\n`);
}
```

Keep startup calls in your existing launcher. For example, a `bin.js` that
imports `main` from `./src/cli.ts` and calls `main()` can still be your npm
bin. Point Wharfie at the **module**, since it calls `main` with Node-style
argv itself.

If your npm bin is the module itself, end it with this guard. Without one,
the packaged app would run your CLI twice, and a workflow would run it on
submission and again in the worker:

```js
if (import.meta.main) main();
```

Wharfie sets `import.meta.main` to `false` in the executable and in activity
bundles. Avoid checks like `import.meta.url.endsWith(process.argv[1])`:
the bundled `import.meta.url` is the executable's path, so launching by
absolute path or through `PATH` can make that check pass a second time.

```sh
"$wharfie" app init --entry ./src/cli.ts --id label-maker
"$wharfie" app manifest .
"$wharfie" app package .
```

The new manifest is the whole integration:

```js
import { defineApp } from '@wharfie/wharfie/app';

export default defineApp({
  id: 'label-maker',
  main: './src/cli.ts',
});
```

Packaging selects the builder's platform and architecture. Copy the executable
path printed under `dist/` into `app` below. Only a leading `wharfie` argument
selects operator commands.

```sh
app='/absolute/path/printed/by/package'
"$app" Ada Lovelace
# Label: Ada Lovelace
```

### What init checks

- Omit `--entry` if `package.json` has one `bin` (string or single-entry map)
  pointing at the module. It never guesses from `main`, scripts or a directory scan.
  Omit `--id` if `name` is already a [valid logical ID](application-structure.md).
  For scoped or dotted names, supply a unique lowercase ID explicitly.
- Use `.js`, `.mjs`, `.ts` or `.mts` source under the project root. Each path
  component starts with a letter, digit or underscore, followed by those
  characters, dots or hyphens. Use source instead of generated `dist` files.
  Both inputs must be regular files up to 1 MiB, without symlinks.
- Init parses direct `export function` and `export const` function or arrow
  definitions, including async functions. For a default export, re-export or
  top-level script, expose a named function in an import-safe module first.
- Init checks direct startup calls to `main`. Prefer `if (import.meta.main)`
  or a separate launcher. A packaged worker can start without `process.argv[1]`,
  so passing it directly to `pathToFileURL` can throw during import. For a
  legacy URL guard, check `process.argv[1]` **first**, import `pathToFileURL`
  from `node:url`, and avoid local bindings named `process` or `__filename`:

  ```js
  if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
  ) {
    main();
  }
  ```

  Init can reject custom guards when it can't tell whether the call would
  run on import.

- Init refuses top-level `await`, converting `import.meta.url` to a file
  location on import, or importing a declared npm package.
  If only your npm launcher needs a file path, do the conversion inside
  `if (import.meta.main) { ... }`, not in the guard itself.
  A packaged executable has no module file, so load JSON
  with `import data from './data.json' with { type: 'json' }`.
- Init doesn't run code or check the modules your entry imports. The same
  limits apply to them. Review code before running later commands;
  [portable module graph rules](application-structure.md) still apply at package time.
- `--print` writes only the proposed JavaScript to stdout. Otherwise init
  creates the manifest exclusively. It never updates your sources, dependencies
  or an existing manifest. Review and merge changes by hand.

## Promote one operation

Separate argument conversion from work. For the example, change `src/cli.ts`
to share the same logic between ordinary calls and a worker:

```ts
export function toDurableInput(args: readonly string[]) {
  return { name: args.join(' ') };
}

export function makeLabel(input: { name: string }) {
  return 'Label: ' + input.name;
}

export function main(argv = process.argv) {
  process.stdout.write(makeLabel(toDurableInput(argv.slice(2))) + '\n');
}
```

`toDurableInput` must be pure: it gets just the application arguments and
returns JSON. The activity receives that input and a runtime, and returns a
JSON result. Keep secrets out of arguments, stored input and output. Choosing
a function doesn't make its external writes safe to repeat.

```sh
"$wharfie" app init --entry ./src/cli.ts --id label-maker --durable makeLabel --print
```

Merge the printed `durable`, `activities` and `workflows` fields into your
manifest. If starting with these exports and no manifest, omit `--print` to
create it directly. This declares a single activity and default workflow named
`task`, with no automatic schedule. Quote a function name that contains `$`,
as in `--durable '$work'`, so your shell doesn't expand it.

```sh
"$wharfie" app package .
# Use the NEW executable path:
app='/absolute/path/printed/by/package'
"$app" Ada
"$app" wharfie run --name first-run -- Ada
"$app" wharfie run --name first-run -- Ada
```

The second named command reopens the retained result (`Label: Ada`). Choose a
new name for a different run. This foreground test needs no installed service.

## Optional: keep a worker running on Linux

Build on a matching glibc Linux host or declare a matching
[package target](cli-reference.md#package-the-app). A macOS executable cannot
run on Linux. On a trusted Linux host, use a non-root account with a running
systemd user manager and lingering already enabled. Set `app` to the Linux
executable path. Use the same account and data root for every command.

```sh
"$app" wharfie service install
"$app" wharfie service status --json
"$app" wharfie start --idempotency-key label-001 -- Ada
"$app" wharfie list --json
```

`start` submits work; the installed resident executes it. Keep the key for
retries of the same submission. To remove the service while retaining data,
run `"$app" wharfie service uninstall`. See [service lifecycle and recovery](cli-reference.md#manage-a-linux-service).

**Verify the local path from a checkout:** after `npm ci`, run
`node scripts/verify-app-init.js`. It installs a packed builder and packages
and relocates plain and durable CLIs. It checks that each CLI runs once by
absolute path, relative path and name through `PATH`, then tests piped input
and named workflow replay with both startup guards and an empty `PATH`.
It does not install a service.
