"""Accept one engine's refusal when only the shared roots are missing.

An engine branch has no counterpart or retained stores, so the judge must
refuse it. This passes solely that refusal, after every other required cell.
It never turns a partial run into qualification; the paired gate does that.
"""
import json
from pathlib import Path
import sys

from contract import Violation, matrix, require, same

# Six root-01 trials need the other real engine or an existing legacy store.
SHARED = tuple(("root-01", name) for name in
               ("first-use-race", "other-engine", "legacy-node", "legacy-cargo",
                "other-schema", "partial-marker"))


def standalone(rows, status, release):
    """Return the passed cells. `status` is the judge's own exit status."""
    same(status, 1, "judge-status")
    require(len(rows) > 3, "short-report")
    header, *_, incomplete, failed = rows
    same([header["command"], header["promotion"]], ["engine", False], "report-command")
    same([failed["result"], failed["assertion"], failed["error"]],
         ["failed", "missing-cells", "Violation"], "other-failure")
    same([incomplete["result"], sorted(map(tuple, incomplete["missing"]))],
         ["incomplete", sorted(SHARED)], "other-missing")
    # The judge's own refusal is the only ending. Nothing else may have failed.
    endings = [row["result"] for row in rows
               if row.get("result") in ("incomplete", "failed", "complete", "caught")]
    same(endings, ["incomplete", "failed"], "other-ending")
    passed = [(row["case"], row["trial"]) for row in rows if row.get("result") == "pass"]
    same(sorted(passed), sorted(matrix(release, False) - set(SHARED)), "standalone-cells")
    mode = "release" if release else "instrumented"
    require(all(row["buildMode"] == mode for row in rows
                if row.get("result") == "pass" and "buildMode" in row), "build-mode")
    return len(passed)


def main():
    _, report, status, mode = sys.argv
    require(mode in ("instrumented", "release"), "mode")
    rows = [json.loads(line) for line in Path(report).read_text().splitlines()]
    count = standalone(rows, int(status), mode == "release")
    print(f"{mode}: {count} cells passed; only the {len(SHARED)} shared-root trials are missing. Not qualified.")


if __name__ == "__main__":
    try:
        main()
    except (Violation, KeyError, TypeError, ValueError) as error:
        # Report lines are allowlisted, but never echo one from a broken run.
        sys.exit(f"preflight: {error if isinstance(error, Violation) else type(error).__name__}")
