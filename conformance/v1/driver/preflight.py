"""Accept one engine's refusal when only the shared roots are missing.

An engine branch has no counterpart or retained stores, so the judge must
refuse it. This passes solely that refusal, after every other required cell.
It never turns a partial run into qualification; the paired gate does that.
"""
from pathlib import Path
import sys

from contract import Violation, decoded, matrix, require, same

# Six root-01 trials need the other real engine or an existing legacy store.
SHARED = tuple(("root-01", name) for name in
               ("first-use-race", "other-engine", "legacy-node", "legacy-cargo",
                "other-schema", "partial-marker"))


def parse(raw):
    """Every line of the judge's own report is one canonical JSON object."""
    rows = [decoded(line) for line in raw.splitlines()]
    require(all(type(row) is dict for row in rows), "report-row")
    return rows


def standalone(rows, status, release):
    """Return the passed cells. `status` is the judge's own exit status."""
    same(status, 1, "judge-status")
    require(len(rows) > 3, "short-report")
    header, subject, *cells, incomplete, failed = rows
    same([header.get("command"), header.get("promotion")], ["engine", False], "report-command")
    same([failed.get(key) for key in ("result", "assertion", "error")],
         ["failed", "missing-cells", "Violation"], "other-failure")
    same([incomplete.get("result"), sorted(map(tuple, incomplete.get("missing", [])))],
         ["incomplete", sorted(SHARED)], "other-missing")
    # The judge's own refusal is the only ending, and passed cells are all that
    # can precede it. A result we do not know might be another failure.
    require("result" not in header and "result" not in subject
            and all(row.get("result") == "pass" for row in cells), "other-ending")
    passed = [(row["case"], row["trial"]) for row in cells]
    same(sorted(passed), sorted(matrix(release, False) - set(SHARED)), "standalone-cells")
    mode = "release" if release else "instrumented"
    require(all(row.get("buildMode") == mode for row in (subject, *cells)), "build-mode")
    # One run judges one engine build. Another build's cell proves nothing here.
    build = [subject["subject"], subject["payloads"]["engine"]["sha256"]]
    require(all([row.get("engine"), row.get("engineSha256")] == build for row in cells), "other-engine")
    return len(passed)


def main():
    _, report, status, mode = sys.argv
    require(mode in ("instrumented", "release"), "mode")
    count = standalone(parse(Path(report).read_bytes()), int(status), mode == "release")
    print(f"{mode}: {count} cells passed; only the {len(SHARED)} shared-root trials are missing. Not qualified.")


if __name__ == "__main__":
    try:
        main()
    except (Violation, KeyError, TypeError, ValueError) as error:
        # Report lines are allowlisted, but never echo one from a broken run.
        sys.exit(f"preflight: {error if isinstance(error, Violation) else type(error).__name__}")
