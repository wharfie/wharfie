# Rust schedules and webhooks

[Write an application in Rust](../rust-applications.md) · [Operate the Rust resident](../rust-operations.md)

Start with the [optional fields in the count-words manifest](../rust-applications.md#start-a-workflow-on-a-schedule-or-webhook).
The schedule passes its `input` directly to `words`. The webhook passes the
JSON request body. Neither calls the CLI mapper. A worker or service must
be running to observe schedules or receive requests. See
[operate triggers](#operate-schedules-and-webhooks) for
credentials, delivery IDs and recovery.

On macOS, add `"runAtLogin": true` to the `morning` schedule to also
[run once per GUI login](upgrade.md#run-at-login-on-macos).
Keep `overlap` set to `coalesce`. Omit `runAtLogin` for a portable calendar.

For a Rust worker on a Mac, add `"waitForFullWake": true` to that same
schedule to [defer during maintenance wakes](#wait-for-full-wake-on-macos).
It requires `"overlap": "coalesce"` and works with or without `runAtLogin`.
Omit it for the default behavior, including when targeting other platforms.

## Operate schedules and webhooks

Declare [triggers in the manifest](../rust-applications.md#start-a-workflow-on-a-schedule-or-webhook).
Use `wharfie trigger-status` to see each schedule's last decided minute
(`horizon`), skipped occurrences and the latest run names. Use those names
with `inspect`, `cancel` or `output`. The prefixes `wso_` and `whd1_` are
reserved for these runs. To see whether a schedule's runs succeed, see
[find a schedule that keeps failing](health.md#find-a-schedule-that-keeps-failing).

**Schedules.** The first revision starts its schedules when a worker first
sees open admission. A worker started during a pause can drain queued runs
without starting the calendar. Later revisions receive their progress at
handoff. Cron has five
fields separated by single spaces. Use `*` or ascending comma-separated
numbers; Sunday is `0`. The default is UTC. In a named zone a repeated minute
runs at its first instant. Missing minutes count at the first real minute
after the gap, together with any match there.

`trigger-status` shows `inspectingRevisionId` and `inspectingTimeZoneData` for
the executable you ran. Compare them before upgrading: named zones use the
rules built into that executable, independent of the machine. The Rust
lockfile selects IANA 2026f; Node 24.13.1 uses 2025c. A change in local law
can therefore give different UTC times. Use UTC for a fixed instant.

`missed: "latest"` starts only the newest missed occurrence. `overlap: "allow"`
permits concurrent runs. With `"coalesce"`, an unfinished or uncertain run
holds the schedule until it settles.

Pause stops new admissions without consuming missed minutes. On handoff an
unchanged schedule keeps its progress. To change, add or remove a schedule,
review the [reset list at handoff](upgrade.md#upgrade-or-roll-back).
If more than 366 days are outstanding, the worker refuses to guess. Inspect
`trigger-status`, stop the worker and resolve any coalesced run. To deliberately
skip all outstanding minutes, run `wharfie reset-schedule --schedule ID` and
restart the worker.

### Wait for full wake on macOS

For an activity that needs time to collect a receipt after a write, put
`"waitForFullWake": true` on its Rust schedule alongside `"missed": "latest"`
and `"overlap": "coalesce"`. Omission lets work start during maintenance.
Changing this policy requires the normal schedule reset at revision handoff.

The worker binds the calendar even during a maintenance wake. It leaves the
minutes and any login undecided until a full wake, then admits at most the
usual latest catch-up. A due minute can still satisfy a login. An already
queued run keeps its place across restart: each activity, including a
successor or an explicitly permitted retry, must pass the wake check before
claim. No attempt deadline starts while deferred. Other schedules, manual
work and webhooks can still run. A running attempt keeps its hard deadline
and normal recovery rules. The worker neither holds the Mac awake nor
repeats a write because it observed sleep.

For opted-in schedules `wharfie trigger-status` shows `waitForFullWake`
and `wakeGate`. Its `state` is a **live sample on the inspecting host**.
`blockedReason` is
`maintenance-wake`, `wake-state-unavailable`, or `null` for `full`.
`lastClosed` retains the most recent transition the worker observed to a
closed gate for this definition (`reason`, `epoch`, `atUnixMs`), or `null`.
It can explain a delay after you open the lid. It doesn't imply a slot was due.
Use `horizon` and `latest` to see progress. The worker checks again on its
regular turns; it doesn't request a wake.

The signal is a best-effort snapshot of the IOKit root power domain's
`System Capabilities`: CPU with system graphics indicates full wake;
CPU without graphics indicates maintenance. This doesn't measure screen
power, user activity or login. Public registry APIs expose the property,
but its availability and meaning can vary by hardware and OS release.
A transition can race dispatch and a full wake guarantees no minimum
awake time. Missing or unusable data (including on non-Mac Rust workers)
means `unknown`: the schedule waits, potentially indefinitely. The Node
resident refuses this policy. Omit it for portable work.

### Webhook delivery

For the `count-words` example, set `app` to the built executable
and supply a private random bearer token in `WHARFIE_WEBHOOK_TOKEN_COUNT`.
Start the worker in that environment:

```sh
WHARFIE_WEBHOOK_PORT=8080 "$app" wharfie worker
```

Without a port there is no listener. Provide the variables to the actual
worker process, for example via a private systemd `EnvironmentFile` in a
service override. The generated unit and plist do not copy credentials.

From another terminal with the same token:

```sh
curl --fail-with-body http://127.0.0.1:8080/hooks/count \
  -H "Authorization: Bearer $WHARFIE_WEBHOOK_TOKEN_COUNT" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: delivery-1' \
  --data '{"words":["one","two"]}'
```

- Use `WHARFIE_WEBHOOK_TOKEN_<ID>` for each route, uppercasing the ID and
  replacing `-` with `_`. Use 32–256 random URL-safe characters. The default
  host is `127.0.0.1`. Set `WHARFIE_WEBHOOK_HOST` to an IP address. Except on
  `127.0.0.1` or `::1`, HTTPS is required: set `WHARFIE_WEBHOOK_TLS_CERT_FILE`
  and `WHARFIE_WEBHOOK_TLS_KEY_FILE` to the PEM chain and matching key.
- POST up to 64 KiB of JSON. Use a stable delivery ID of 1–256 visible ASCII
  characters without spaces. To take it from a top-level string in the body
  instead of the header, set `deliveryIdField` on that webhook.
- `202` returns `name` and `runId` after admission. Retry an uncertain response
  or `503` with the same ID and input. The same delivery returns the original
  run, including during a pause. A changed request or revision gets `409`.
  New deliveries during a pause get `503`.
