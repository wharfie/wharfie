# Upgrade an installed service under load

`--drain` is in the development checkout, not the published v0.0.17 preview.
A v0.0.17 service can't drain, so its first update has to run without the flag
while it's idle. No repository test covers that upgrade yet.

Use two packaged releases of the same app, both built with managed drain
support. Keep both executables. On the Linux systemd user host use the same
account and `WHARFIE_DATA_ROOT` as installation. From a remote controller,
use the original deployment journal root and exact deployment instance.

```sh
# On the host, from the desired B executable:
./app-b wharfie service update --drain --json

# Or on the controller, for an existing single-node deployment:
./app-b wharfie deployment update --drain --deployment-instance "$instance" \
  --data-root "$journal_root" --json
```

For a remote drain the controller first reads A's selection and admission
generation from the pinned guest. If A lacks generation support, this fails
before the controller records intent. Update once without `--drain` when A
is idle. If A explicitly rejects the pause (`source-rejected-drain`), A stays
selected. The controller clears the request only after it verifies A's
health and the guest's retirement of that exact request.

Without `--drain`, an ordinary busy update refuses the switch. A refused
`deployment update` stays pending in the journal. Before retrying it with
`--drain`, run `deployment recover` from the current release A.

With `--drain`, Wharfie verifies the installed source A and stages B. A's resident atomically
records `QUIESCING`, closes fresh admissions and captures its schedule cursors.
Requests accepted before that transaction still belong to A. Exact replays,
signals, timers and existing attempts can progress. A fresh submission or
scheduled start cannot cross the close. The updater never cancels work.

The command waits up to **60 seconds per invocation** for durable work,
separate from transfer, host operations and verification. It scans the entire
run directory, including waits without dispatchable work. Local nonzero
`pending` / `in-flight` receipts contain `admission.state: CLOSED`, a
`drain-timeout` or `drain-blocked` reason and `blockingWork` with a count and
bounded sample. Remote failures give the reason and count on stderr when
confirmed; the deployment journal still names A as current and B as pending.
No controller has to stay running to keep the pause in effect.

## Resume, inspect or retain A

- **To continue:** repeat the same B command, including `--drain`, after
  settlement. You can also run B's `service recover` or `deployment recover`
  with the same instance and journal root. Recovery reads the persisted
  transition. A third release cannot replace it. Use this procedure after an
  interrupted command, lost reply or restart too.
- **If the guest is open but the controller still names B as pending:**
  opening alone cannot tell you whether A ever paused. Choose A's
  `deployment recover` to keep A, or B's to continue. Recovery checks the
  original generation or traces the guest's reopen to that exact pause.
  A later manual pause and resume cannot supply that proof.
- **If a manual pause supersedes the request:** recover from A to verify
  that it is healthy and retire the stale request. Check whether the command
  reports that the pending update was cleared. A separate pause stays closed;
  resume it explicitly before starting a fresh drain. A manual admission
  change cannot authorize coordinator replacement.
- **To inspect on the host:** `./app-a wharfie admission status --json`
  includes the pending target in `serviceDrain.target`. Check
  `./app-a wharfie service status --json` and
  `./app-a wharfie inspect --run-id "$run" --json`.
  Supply a required signal or investigate an uncertain
  effect before retrying. `deployment exec` refuses a guest with a pending
  drain, because its service is not settled. Without host access, abandon the
  drain first, deliver the signal or cancel the run, then drain again. Do not use manual `admission resume` or `handoff`
  to release a managed drain. Independent manual pauses are not adopted.
- **To abandon before selection changes:** while A is still the selected
  `QUIESCING` source, run `./app-a wharfie service recover --json` or
  `./app-a wharfie deployment recover --deployment-instance "$instance" --data-root "$journal_root" --json`.
  This explicitly retains and reopens
  healthy A, including any unfinished work. This is also the way to restore
  access through `deployment exec` for a waiting guest: finish recovery
  before using remote commands requiring settled authority. Once source
  quiescence has been recorded, finish the exact B transition first unless
  a failed B already selected A for restoration. If B
  is already fully open but the journal still names A, settle from B before
  requesting a separate rollback.
- **If B fails to start definitively:** activation restores A. An update
  reports `failed` / `source-restored`; use A's `deployment recover` to
  settle a pending controller journal. Uncertain start or recovery failures
  are not evidence of restoration. Inspect and retry from B; a dead owner
  still requires the normal [coordinator recovery](remote-recovery.md)
  procedure. A timeout is never authority to take over a writer.
- **If A dies holding authority while the drain is pending:** remote
  takeover requires a guard-capable installed A, even for an older journal.
  Follow
  [recover a source killed during a pending drain](remote-recovery.md#recover-a-source-killed-during-a-pending-drain),
  then continue to B or retain A as allowed by the recorded phase. At
  `QUIESCENT` on the way to B, finish from B.

Before stopping A, Wharfie checks B's sealed schedule policies against the
captured inventory. A changed, added or removed schedule returns
`schedule-reset-required` and retains A. This operation never approves a
reset. Keep the same schedules for a drain, or approve the change yourself:
pause A with `admission pause`, wait until it is quiescent, run B's
`service update` without `--drain`, then B's `admission handoff` with
`--reset-schedule`. See [pause, drain and switch
revisions](cli-reference.md#pause-drain-and-switch-revisions). The local
handoff limit is 94 schedules.

After the verified switch, B adopts the exact closed generation
and carries each unchanged horizon forward in the same transaction that
reopens admission. Missed minutes follow the normal schedule policy. A
restart cannot reset progress to the current minute.

A drain that paused admission pins the revision it reopens. That includes A
after a schedule refusal, a restoration or an abandoned drain. Once admission
pins a revision, use `service update --drain` or `deployment update --drain` for
further updates. To return to the retained deployment release, run:

```sh
./app-b wharfie deployment rollback --deployment-instance "$instance" \
  --data-root "$journal_root" --json
```

Rollback automatically hands the schedule cursors back to A when admission
is pinned to B. It needs no local A executable or extra flag. If interrupted,
use [deployment recover](remote-recovery.md#roll-back-a-settled-deployment)
to finish that request, including reopening admission.

Success requires an independently healthy exact selection **and** open
admission. The guest also has to prove the exact installed artifact through
`service status` before the controller settles its journal. A successful
retry for the already selected release does not switch it again.

## Reproduce offline

From the pinned development checkout:

```sh
npm test -- --runInBand test/runtime/services/systemd-service-drain.test.js \
  test/runtime/single-node-deployment-update.test.js \
  test/runtime/single-node-remote-activation.test.js
```

These exercise the ledger, activation and schedule transactions with a
simulated service manager and bounded SSH fixtures. They do not provision a
machine or exercise a live systemd manager.
