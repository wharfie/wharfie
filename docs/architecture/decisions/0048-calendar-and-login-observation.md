# 0048 — Calendar and login observation

**Status:** Proposed · **Date:** 2026-12-23

## Context

UTC is a stable occurrence key but cannot express a fixed wall time through
an offset change. Starting work on every worker launch also turns a crash or
an upgrade into an extra refresh. Preserve [ADR 0026](0026-resident-workflow-schedules.md)
for declarations that omit the new fields.

## Decision

`timeZone` selects `UTC` or an exact name in the runtime's ICU zone list.
Keep the original five-field cron syntax, UTC scan limit and UTC-minute
identities. Interpret the fields in the named calendar, using the earlier
instant in a fold. Map missing civil minutes to the first real minute after
the gap and merge coincident matches. Use the same evaluator for inspection
and dispatch. Never consult the host default zone. An unsupported offset
or calendar fails closed. Omission does not add fields to a sealed revision.

`runAtLogin: true` requires [coalescing](0047-local-admission-and-scheduled-revision-handoff.md)
and a coordinator-bound worker in a macOS Aqua session. Match the process
and GUI audit sessions for the effective user. Derive an opaque token from
the boot UUID, user and audit session. Never accept an authored token or
expose OS reports, raw identities or the token in operator output. A
foreground driver resolves no calendar or login.

At the first eligible observation, wait for any outstanding slot. If there
are missed minutes, satisfy the login with the latest calendar occurrence
and retain skipped-slot evidence. Otherwise admit a login-only occurrence
at the observed UTC minute, permitting a zero-length scan. Its key binds
application, schedule and session; two logins in one minute are distinct.
An immutable per-session index, occurrence, cursor and workflow commit
together under the same ownership, authority, revision and admission fences.
Login causes use version 2. The version 2 cursor remembers the latest login
even after empty scans and later calendar admissions. Check its receipt
against the session index before reopening admission. A handoff or reset
carries that reference as prior evidence, never as an occurrence of the new
binding. A missing index cannot turn an already consumed login into a new
catch-up. Verify the current session's receipt and run on restart. Calendar-only
causes retain their version 1 representation and identity.

## Consequences

Calendar policy changes require an explicit reset. A reset cannot erase a
consumed login. A closed admission barrier, unavailable GUI proof or prior
uncertainty cannot be bypassed with an extra login job. Only observed
sessions participate; the observer does not reconstruct past logins while
offline. Both binaries in an upgrade or rollback must understand the stored
schemas. Qualify the target Node/ICU data when updating the runtime.
