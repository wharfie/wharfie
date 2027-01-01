"""Check the saved hosted trace independently of the driver's execution list."""

from collections import Counter
import json
import os
import sys


inventory = {
    None: "unstarted started stale",
    "ELIGIBLE": "pipe file ignored-chld queued-s eintr publication deadline leftover cleanup-log",
    "absent": """
        queued-eof released partial unacknowledged full-cancel between finish cancel
        reap-owner pending-owner after-cancel stuck ignore
    """,
    "BLOCKED": """
        fail-file-sync fail-dir-sync guard-before guard-first guard-death owner-cap owner-cap-gap owner-cap-sweep
        owner-zombie late-guard adopt-gap late-owner-empty
        partial-live start-epipe cancel-epipe altered crossed late
        expired-release expired-launch expired-write unknown unknown-group unknown-pipe unknown-file
        reap-pipe reap-file reap-file-post reap-cap pending-helper
        late-group late-read late-eof late-pipe late-file
        sample-gap cancel-gap terminal-gap oversize truncated trailing nonzero
        cap late-zero late-grace late-log no-drain terminal-hang watchdog
    """,
}

expected = Counter((name, outcome) for outcome, names in inventory.items() for name in names.split())
if sum(expected.values()) != 74 or len({name for name, _ in expected}) != 74:
    raise SystemExit("Expected 74 distinct supervision cases in the inventory")

receipt, *rows = map(json.loads, sys.stdin)
if receipt["source"] != os.environ["HEAD_SHA"]:
    raise SystemExit("Wrong supervision trace revision")
observed = Counter((row["case"], row.get("decision")) for row in rows)
if observed != expected:
    raise SystemExit(f"Missing: {expected - observed}; extra: {observed - expected}")
print(f"Verified {len(rows)} supervision cases and outcomes")
