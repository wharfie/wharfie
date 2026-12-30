# Package files, npm packages and local helpers

`wharfie.inputs.json` lists everything an existing JS or TS app needs in its
executable: source modules, SQL or template files and npm packages. It also
names the programs that each host must install. `wharfie app prepare-inputs`
turns the list into an ordinary v4 app for `wharfie app package`, without a
custom staging script.

This command is in the [v0.0.19 preview](installation.md). Apps
without `wharfie.inputs.json` package exactly as before.

## Declare the inputs

This app reads a ZIP file, runs a stored query and draws a report with a
program installed on the host:

```json
{
  "schemaVersion": 1,
  "requires": {
    "version": ">=0.0.19",
    "features": ["embedded-assets", "locked-dependencies", "supervised-helpers"]
  },
  "app": {
    "id": "label-report",
    "main": "./src/cli.ts",
    "durable": "report",
    "activities": { "report": { "path": "./src/report.ts" } },
    "workflows": {
      "report": {
        "steps": [
          {
            "id": "report",
            "kind": "activity",
            "activity": "report",
            "input": { "kind": "workflow-input" }
          }
        ]
      }
    }
  },
  "sources": ["src/cli.ts", "src/report.ts"],
  "assets": { "query": "sql/query.sql" },
  "dependencies": ["jszip"],
  "helpers": {
    "renderer": { "required": true, "sha256": "<64 hex digits>" },
    "preview": { "required": false, "sha256": "<64 hex digits>" }
  }
}
```

- `app` is the same definition that [`defineApp`](application-structure.md)
  accepts, as JSON. `externalPackages` is not supported here.
- `sources` lists each JS, TS or JSON module, including the ones your
  entrypoints import. `assets` gives each data file a lowercase logical name.
- `dependencies` names direct dependencies in `package.json`. Versions come
  from `package-lock.json`.
- `requires` is optional. Preparation compares it with the builder you invoked
  before it opens any other file. To see what your builder offers, run
  `wharfie app prepare-inputs --capabilities`.

Every path is one exact file relative to the project. There are no globs, so a
new or private file is never picked up by accident.

## Prepare and package

```sh
wharfie app prepare-inputs                 # Check only
wharfie app prepare-inputs --out prepared  # Stage a new directory
wharfie app package prepared
```

Both forms print a JSON receipt. `embedded` has the name and SHA-256 of each
source and asset that reached the executable, and the version and npm
integrity of each package, including indirect ones. `install` lists what each
host must provide. `host` says whether this machine has those helpers. The
receipt has no file contents, absolute paths or user names, and its
`revisionId` matches the one from `wharfie app package`.

Preparation never replaces an existing directory. Remove `prepared` yourself
before you stage again, and keep it out of version control. If you stopped
`app package` partway, run `chmod -R u+w prepared` first: it leaves a read-only
copy there.

Your code, npm packages, install scripts and helpers don't run during
preparation. It ignores `tsconfig.json`, bundler configuration, `node_modules`
and an existing `wharfie.app.js`. Packages are downloaded from the lock's
registry URLs, so preparing an app with `dependencies` needs network access.

### Read embedded files

Read an asset beside its module in one of these forms. They also work when you
run the source with Node:

```js
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const query = readFileSync(
  new URL('../sql/query.sql', import.meta.url),
  'utf8',
);
async function loadPage() {
  return readFile(path.join(import.meta.dirname, 'page.html'), 'utf8');
}
```

Import Node's readers directly or bind them with `const` and `require`.
Preparation won't replace custom readers or the callback form of `readFile`.

The file name must be a literal. Use `utf8`, or leave out the encoding to get a
`Buffer`. `import.meta.dirname` works too. A packaged app has no source
directory, so preparation stops with a file and line if a module uses its own
location in any other way, or exports it to another module. If your CLI module also starts itself, end it with
`if (import.meta.main) main();`.

### What cannot be prepared

| Refused                                                                  | What to do                                                     |
| ------------------------------------------------------------------------ | -------------------------------------------------------------- |
| Symbolic links, special files, `..`, dotfiles and non-ASCII names        | Copy the file to a plain path in the project                   |
| Paths that differ only by case, or from the name on disk                 | Use one exact name                                             |
| Files over 4 MiB, or over 16 MiB combined                                | Ship large data separately                                     |
| A file that changes during preparation                                   | Run the command again                                          |
| A declared asset or package that nothing uses                            | Remove it                                                      |
| Packages with install scripts, native addons or platform restrictions    | Use `externalPackages` in an ordinary app                      |
| Packages that compute module names or look for their own installed files | Choose another package, or ship its standalone build as source |
| Packages that can load an optional package missing from the lock         | Add the optional package, or choose another                    |
| Lock files with links, or `package.json` ranges out of date              | Run `npm install`, and use registry versions                   |
| Overrides outside the range that a package asks for                      | Remove the override                                            |
| Lock files older than `lockfileVersion` 3                                | Run `npm install --lockfile-version 3`                         |
| Top-level `await`, except after `if (import.meta.main)`                  | Move it into a function                                        |

## Provide helpers on each host

A helper is a program such as an interpreter or renderer that you install
separately. Set one environment variable for each to its absolute path. The
receipt prints the names:

```sh
export WHARFIE_HELPER_RENDERER=/usr/local/bin/renderer
"$app" wharfie inputs
```

`wharfie inputs` reads a receipt sealed into the revision without loading the
application CLI. It shows what the executable embeds and checks each helper by
its digest, without running it. It exits with status 1 if a required helper is
not `verified`:

| Status     | Meaning                                                |
| ---------- | ------------------------------------------------------ |
| `verified` | The file matches a declared digest                     |
| `unbound`  | The variable is not set                                |
| `unusable` | The path is not an absolute path to an executable file |
| `mismatch` | The file is different from every declared digest       |

Get a digest with `shasum -a 256 /usr/local/bin/renderer`. `sha256` can also be
a list, with one digest for each platform or release you accept. The bound path
can be a link for a direct run. For a macOS login profile, use the canonical
path printed by `realpath /usr/local/bin/renderer` instead. Upgrade preflight
rejects links, including links in parent directories.

An installed service doesn't see variables from your shell. For a Linux user
service, put them in a file under `~/.config/environment.d/`, run
`systemctl --user daemon-reload` and restart the service. The launcher for a
[macOS login worker](cli-reference.md#bind-a-macos-login-worker) clears every
variable it doesn't know, so editing the plist has no effect. Pass
`helpers: { renderer: '/usr/local/bin/renderer' }` when you prepare its profile.
`launch.sh ops inputs` then checks what the worker sees.

### Run a helper

In an activity, pass the helper's name to
[`runtime.helpers.run`](application-structure.md#run-a-supervised-local-helper)
as `executable`. The usual timeout, output and process-group limits apply:

```js
export async function report(input, runtime) {
  const run = (executable) =>
    runtime.helpers.run({
      executable,
      args: [input.label],
      env: {},
      timeoutMs: 30_000,
    });
  const page = await run('renderer');
  const preview = runtime.helpers.available('preview')
    ? await run('preview')
    : null;
  return { page, preview };
}
```

The helper gets only the variables in `env`. A script that starts with
`#!/usr/bin/env python3` needs a `PATH` there, such as `/usr/bin:/bin`.

If a required helper isn't verified, no activity in the app starts its handler.
The run fails and names the helper and its status. To read the reason for a
failed scheduled run, find it with `"$app" wharfie list`, then run
`"$app" wharfie output --run-id <id> --confirm-sensitive-output`. Later runs
work again once the program is back, without a worker restart.

An unavailable optional helper disables only itself: `available` returns
`false`, and running it fails. Once an app declares helpers, it can't run other
executables through `runtime.helpers`. Supervised helpers need a packaged app
on macOS or Linux, so `wharfie app run` can't use them.

### Between the check and the run

Wharfie checks a helper again each time it runs. Checking a file and starting
it are still two steps, and the program could be replaced between them. `run`
in the declaration chooses how to handle that:

- `"copy"`, the default, copies the program into private scratch while hashing
  it, then starts that copy. A later change to the original has no effect. The
  copy takes time for a large program. On macOS, the first start of a new
  100 MB binary can take several seconds, which counts toward `timeoutMs`.
- `"in-place"` starts the bound path. Use it for programs that find libraries
  beside themselves, as many interpreters do, or when scratch doesn't allow
  execution. Most programs that ship with macOS, such as `/bin/sh` and
  `/usr/bin/sqlite3`, also need it: macOS stops a copy of them, although
  `wharfie inputs` reports them as `verified`. Wharfie compares the file just
  before and after the run and refuses the result if it changed. A program
  replaced in the moment between still **runs**, so its side effects can happen.

The digest covers one file. It doesn't cover libraries, plugins, configuration
or the interpreter named in a script's `#!` line. Another process running as
the same user can also change private scratch. This guards against upgrades and
mix-ups, not against a hostile account.

## Before you share an executable

The receipt lists what you embedded, but it can't tell whether a declared file
is private. Review `assets` and `sources` for secrets. Like every Wharfie
executable, the result also has a source map that records where Wharfie was
installed on the build machine. Build from a neutral directory if that path is
sensitive.

To check the whole path from a Wharfie checkout, run
`npm run verify:package:inputs`. It packages one app, moves the executable away
from its deleted project, searches its decompressed contents for private files
and tries missing and replaced helpers.
