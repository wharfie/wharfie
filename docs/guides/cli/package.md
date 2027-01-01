# Package the app

[CLI and runtime reference](../cli-reference.md) · Node host

For the shortest local path, omit `targets`: packaging selects the exact host
target and prints a concise result with an actionable next step. Production SEA
packaging currently supports macOS and glibc Linux; Windows target requests are
rejected. On a matching supported host, that step is a copy-pasteable command:

```bash
wharfie app package ./path/to/app
```

The directory holds either `wharfie.app.js` or, for a compiled program, the
data-only [`wharfie.app.json`](../native-applications.md). `app manifest`, `app run`
and `ops --dir` accept both. A native application builds only for its host, so
the multi-target and `--self-deployable` options below don't apply to it.

Declare targets when producing artifacts for other machines. Targets use a
complete Node version and one supported platform/architecture pair:

```js
targets: [
  {
    nodeVersion: '24.13.1',
    platform: 'linux',
    architecture: 'x64',
    libc: 'glibc',
  },
],
```

`--target` filters only a matrix declared in the manifest. Combining it with a
targetless manifest is rejected; remove the filter for this-host packaging or
declare every intended cross-target entry explicitly.

```bash
wharfie app package ./path/to/app --target linux-x64 \
  --json --no-pretty > package-receipt.json
```

Packaging creates target-specific Node SEA executables. Target machines do not
need a preinstalled Node runtime, container runtime, or hosted Wharfie service.
Add `--self-deployable` when the operator SEA should carry an authenticated
Linux x64 glibc SEA for the packaged deployment command.

Keep generated files in a dedicated output directory. Both self-deployable
builds exclude that directory from the source snapshot, including a custom
`--output-dir ./build` inside the app. If application source changes between
the two builds, Wharfie stops before publishing the operator executable.

For consistent macOS identity across releases, pass
`--macos-signing-identity <fingerprint>` to `wharfie app package`. Use the
full 40-hex certificate fingerprint from `security find-identity -v -p codesigning`,
not a name, shortened hash or password. Select at least one Darwin target.
The exact matching identity signs `io.wharfie.app.<app-id>`. A missing or
ambiguous identity, a failed signature check or a mismatched artifact record
stops publication. There is no ad-hoc fallback for a pin. Without this option
the signing identifier remains derived from the unsigned executable bytes.
Each attempt signs a private copy of the verified build. A signing or
verification failure leaves the unsigned executable intact for the next attempt.
Keep credentials out of the manifest. Compare `codesign -d -r-` on the old,
new and rollback binaries and test actual access in the intended login session.

By default, success writes a human summary. With `--json`, it writes exactly
one schema-version 1 `wharfie.application.package` JSON receipt. Its
`artifacts` are sorted by exact target and include each content-addressed
artifact ID, target, SHA-256 digest, byte size, local executable path, and
adjacent artifact-record path. The full application revision and artifact
provenance records remain out of command output.

Use `--json --no-pretty` for compact machine output. Bare `--no-pretty` still
implies JSON for compatibility with reset-era callers, but new scripts should
select `--json` explicitly rather than depend on that bridge.

With `--json`, ordinary manifest/build diagnostics and Wharfie-owned
build-tool output go to stderr, leaving redirected stdout as only the receipt.
App code is trusted and not sandboxed; authored code that deliberately writes
directly to file descriptor 1 or leaves stdout-producing work unawaited
violates this command
contract.

For an immediate handoff on the matching Linux/systemd host where packaging
ran, select the exact path from the receipt and run the packaged operator:

```bash
artifact_path="$(
  node -e "
    const fs = require('node:fs');
    const receipt = JSON.parse(fs.readFileSync('package-receipt.json', 'utf8'));
    if (receipt.artifactCount !== 1) throw new Error('expected one artifact');
    process.stdout.write(receipt.artifacts[0].path);
  "
)"
"$artifact_path" wharfie service converge
```

The receipt and absolute paths are local discovery conveniences. They do not
grant artifact or deployment authority and are not portable between machines.
Wharfie still verifies the executable bytes, canonical `.artifact.json`
sidecar, and embedded revision association at the boundaries that consume
them. Repeating an exact package operation may create or reuse the immutable
destination; the receipt deliberately makes no `created` or `reused` claim.
If the existing executable has lost its owner's execute permission, packaging
stops before it publishes anything. Restore it with `chmod 755`, then package
again.

## Prepare package inputs

```bash
wharfie app prepare-inputs [dir] [--out <name>]
wharfie app prepare-inputs --capabilities
```

Checks `wharfie.inputs.json` in `dir` (default: the current directory) and
prints a JSON receipt of the embedded files and npm packages, and of the
helpers that each host must install. With `--out`, it also creates that new
directory in the project, ready for `wharfie app package`. It never replaces a
directory. No app code, package, install script or helper runs.

`--capabilities` prints the builder version, Node version and features that
`requires` can ask for. It doesn't read a project.

```bash
<app> wharfie inputs [--no-pretty]
```

Prints the embedded inputs of a prepared app and checks this host's helpers
without running them. It exits with status 1 if a required helper is missing or
different, or if the app was packaged without prepared inputs. See
[Package files, npm packages and local helpers](../package-inputs.md).

## Reset-era migration summary

- Unflagged `app package` output is for humans. Add `--json` anywhere a script
  parses or redirects the package receipt.
- A targetless manifest means the exact current host. `--target` no longer
  invents a cross-target request; declare a target matrix before filtering it.
- Packaged direct activity execution moved from `wharfie run --activity` to
  `wharfie activity run --activity`. Top-level `run` now requires `--name` and
  a declared default durable workflow.
- Replace every legacy packaged execution/service per-store override with one
  canonical absolute `WHARFIE_DATA_ROOT`, use the same value for foreground and
  service commands, and do not expect a legacy layout to be discovered;
  Wharfie performs no automatic split-store migration. Continue to pass the
  separate `--data-root` when reopening a self-deployable cloud journal.

## Manifest and packaging limits

The v4 manifest exposes the bounded plain-data workflow and calendar schedule
[definitions](app.md). Its public start and operator commands handle activity,
persisted timer, and current-wait signal continuations, while the exact-revision
resident admits due scheduled workflow runs. Branches, an early-signal inbox,
managed-effect workflow successors, per-schedule pause, arbitrary
packaging assets, signing credentials, and other build secrets remain
unsupported.
External activity packages must be pinned as exact descriptors such as
`externalPackages: [{ name: 'sharp', version: '0.34.4' }]`; ranges, tags, URLs,
and ambient dependency resolution are not accepted. Multiple entries must use
lowercase npm registry names, be unique, and be sorted by name.

Wharfie resolves those packages from the application's npm v3 lockfile, not
from its ambient `node_modules`. Each external must be a root production or
optional dependency. Wharfie checks the requested roots and their dependencies
without resolving unrelated root declarations, including development tools.
The entire lockfile still contributes to the application revision.

Dependencies must ship usable bytes for the target: packaging does not run
package lifecycle scripts or create `bin` links. Private registries, workspace
lockfile selection, and musl Linux are unsupported. See
[application structure](../application-structure.md) for a manifest example.
