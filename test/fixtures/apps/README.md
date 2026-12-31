# Maintained application test fixtures

These applications are test inputs. Supported application starters live in
[`examples`](../../../examples).

- `authored-hello-world` exercises manifest-syntax authoring, a CLI, one activity,
  a finite workflow, a UTC schedule, and exact package targets.
- `native-kitchen-sink` exercises multiple package targets and an exact LMDB
  native dependency closure. Its lockfile and `config.js` dependency pin travel
  with the application when tests copy it into temporary storage.
- `native-program` is one C source file. The native application tests compile
  it with `cc` as a CLI, a durable argument mapper and named activities. Tests
  that need a compiler are skipped without one, but fail if CI lacks it.
- `workflow-crash`, `resident-authored-crash`, and `systemd-service` exercise
  workflow recovery, resident recovery, and service supervision.
- `checkpoint-worker` runs a bounded self-exec helper and publishes synthetic
  rows and a cursor in SQLite. `npm run verify:checkpoint-worker` packages an
  isolated copy on macOS arm64 or Linux x64 glibc, moves just the executable
  to an empty `PATH` environment, and compares ordinary CLI, manual activity,
  resident workflow and a real UTC minute tick. A timed workflow compares a
  cooperative expiry (`FAILED` with a verified deadline error) with a stuck
  handler (`BLOCKED` with no terminal). Both retain the same deadline seen
  by the handler and start no successor. Other cases exercise a worker exit
  after commit, failed scratch removal after a verified terminal, a real
  `SIGTERM` exceeding the 30-second drain, process suspension with scratch
  loss, and operator cancellation during a native SQLite lock wait. The last
  case must retain coordinator authority and refuse an unattended replacement.
  Four more cases run a supervised helper whose grandchild holds a real
  SQLite write lock and ignores TERM. Deadline, cancellation, drain and
  resident SIGKILL must all deliver TERM, eliminate the process group and
  release the lock. The killed-owner case then uses inspected takeover,
  exact receipt replay and recovery of the original uncertain attempt.
  It also checks `retire-unknown` and replay of the recorded decision.
  With the resident stopped, a named foreground audit checks the first
  committed page after a missed UTC minute. The durable schedule cursor,
  queued writer and two older audits must stay untouched. The replacement
  then drives the audits while the writer stays fenced. An admission scenario
  pauses during an active attempt, drains queued work and restarts closed.
  A second build adds an independent schedule. Transfer a real missed minute,
  keep the first scheduled attempt open for over two periods, verify skipped
  slots and a 150-second probe start budget, then roll back and refuse an
  obsolete start. In a separate opt-in supervisor
  scenario, a stopped helper holds a lock after resident death. Refuse a
  paused owner, a surviving group and edited or stale profiles. After group
  exit, allow one replacement, recover without redispatch and restart cleanly.
  Run as a non-root user so a `0500` directory really denies removal.
  Suspension is not a host sleep test. Allow several minutes; the verifier
  deletes its temporary state on completion.

### macOS login and replacement proof

From a non-root macOS arm64 Aqua session, run this separate two-build check:

```bash
npm run verify:checkpoint-worker -- --macos-login
```

It bootstraps randomly named, disposable LaunchAgents, without installing a
login item. Each uses a private home, control store, SQLite fixture and the
[same launcher for worker and operators](../../../docs/guides/cli-reference.md#bind-a-macos-login-worker).
The check compares actual signatures, rejects a broken update and an unrelated
signed executable, kills the enrolled worker, checks one replacement and
transfers a paused calendar to a new revision and back. Odd `Pacific/Chatham`
minutes fall on even UTC minutes. After a real tick the verifier suspends
only its idle worker across two more due times. It checks one catch-up,
one skipped slot, an unchanged epoch, no repeated login and one committed
SQLite page per completed run. A separate store with a seeded missed
window exercises combined login and calendar catch-up, including a `TERM`
while the activity is running. This simulates a logout signal, not actual
logout, sleep or reboot.

The default ad-hoc build must have a different designated requirement on
upgrade. To require continuity across two builds and rollback, append
`--macos-signing-identity <40-hex-fingerprint>` using an available signing
identity. The verifier requires that leaf certificate, the stable app
identifier and the same designated requirement. It does not test access
to protected user data.

### macOS upgrade preflight proof

On a Mac, run the [upgrade preflight](../../../docs/guides/macos-upgrade.md)
against two real packages:

```bash
npm run verify:checkpoint-worker -- --macos-upgrade
```

It upgrades, rolls back and upgrades again through the reference launcher and
supervisor with a real calendar. The preflight must refuse a live worker, a
missing access answer and a denied one, then print the handoff command that the
worker accepts. The launcher runs in the verifier's own process tree with a
simulated job name. It doesn't load a LaunchAgent, sign in again or test macOS
privacy decisions.

### Other fixture checks

All fixture JavaScript is included in the normal repository lint run and in
`npm run typecheck:test`. Tests that load or run an authored application must
use [`createIsolatedAuthoredAppFixture`](../../helpers/isolated-authored-app.js)
so generated revisions and dependency files stay in an owned temporary copy.
The helper verifies that tracked source stayed unchanged and cleans its copy.

Run the ordinary fixture and command tests with the pinned checkout tools:

```bash
npm run test:js -- --runInBand \
  test/helpers/isolated-authored-app.test.js \
  test/packaging/app-commands.test.js \
  test/cli/cmds/ops-list-command.test.js
```

The native fixture uses a narrow test-only declaration in
[`test/types/lmdb-esm.d.ts`](../../types/lmdb-esm.d.ts) because LMDB 3.4.4 ships
a CommonJS export assignment in its ESM declaration. `tsconfig.test.json` maps
only the `lmdb` type import to this file; runtime resolution still uses the
exact native package. Remove that declaration and path mapping
when the dependency supports NodeNext checking directly.

The host-native dependency proof remains opt-in because it rebuilds and loads
LMDB for the host platform:

```bash
npm run test:native
```

Fixture moves must preserve app IDs, manifest behavior, and exact dependency
pins; update every test import and directory reference when relocating one.
