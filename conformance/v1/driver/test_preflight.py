"""A standalone engine run passes only for the six roots it cannot supply."""
from copy import deepcopy
import unittest

from contract import Violation, canonical, matrix
from preflight import SHARED, parse, standalone


def report(release):
    mode = "release" if release else "instrumented"
    digest = "0"*64
    rows = [dict(command="engine", promotion=False),
            dict(subject="rust", buildMode=mode, payloads=dict(engine=dict(sha256=digest)))]
    for case, trial in sorted(matrix(release, False) - set(SHARED)):
        rows.append(dict(result="pass", case=case, trial=trial, buildMode=mode,
                         engine="rust", engineSha256=digest))
    rows.append(dict(result="incomplete", missing=[list(cell) for cell in sorted(SHARED)]))
    rows.append(dict(result="failed", assertion="missing-cells", error="Violation"))
    return rows


class Standalone(unittest.TestCase):
    def test_exact_refusal_in_both_builds(self):
        self.assertEqual(standalone(report(False), 1, False), 183 - 6)
        self.assertEqual(standalone(report(True), 1, True), 129 - 6)

    def test_every_other_outcome_is_refused(self):
        def edit(rows, index, **fields):
            rows[index].update(fields)

        def drop_and_report(rows):
            # An honest judge names the seventh missing cell as well.
            lost = rows.pop(2)
            rows[-2]["missing"].append([lost["case"], lost["trial"]])

        failure = dict(result="failed", assertion="projection", error="Violation")
        complete = dict(result="complete", command="engine", cells=183)
        cases = {
            "other-failure": [lambda r: edit(r, -1, assertion="projection"),
                              lambda r: edit(r, -1, assertion="harness", error="OSError"),
                              lambda r: edit(r, -1, result="incomplete"),
                              lambda r: r.append(complete)],
            "other-missing": [drop_and_report,
                              lambda r: r[-2]["missing"].pop(),
                              lambda r: edit(r, -2, result="failed"),
                              lambda r: r.pop(-2)],
            "other-ending": [lambda r: r.insert(4, failure), lambda r: r.insert(4, complete),
                             # The right cell, which did not pass.
                             lambda r: edit(r, 4, result="failed"), lambda r: r[4].pop("result"),
                             # Neither an engine run's own result nor one we know.
                             lambda r: r.insert(4, dict(r[4], result="exercise")),
                             lambda r: r.insert(4, dict(r[4], result="refused")),
                             lambda r: r.insert(4, dict(subject="blood", buildMode="instrumented")),
                             lambda r: edit(r, 0, result="failed"), lambda r: r.pop(1)],
            # The judge's list alone is not evidence that the rest passed.
            "standalone-cells": [lambda r: r.pop(2),
                                 lambda r: r.insert(2, deepcopy(r[2])),
                                 lambda r: r.insert(2, dict(r[2], case="root-01", trial="other-engine"))],
            "build-mode": [lambda r: edit(r, 2, buildMode="release"), lambda r: r[2].pop("buildMode"),
                           lambda r: [row.pop("buildMode") for row in r[2:-2]],
                           lambda r: edit(r, 1, buildMode="release"), lambda r: r[1].pop("buildMode")],
            # The cell and its mode are right, but another build passed it.
            "other-engine": [lambda r: edit(r, 2, engine="blood"),
                             lambda r: edit(r, 2, engineSha256="1"*64),
                             lambda r: r[2].pop("engineSha256"),
                             lambda r: edit(r, 1, subject="blood")],
            "report-command": [lambda r: edit(r, 0, command="controls"),
                               lambda r: edit(r, 0, promotion=True), lambda r: r.pop(0)],
            "short-report": [lambda r: r.__delitem__(slice(1, -2))],
        }
        for rule, edits in cases.items():
            for number, change in enumerate(edits):
                with self.subTest(rule=rule, edit=number):
                    rows = report(False)
                    change(rows)
                    # Any other exception could hide a missing check.
                    with self.assertRaisesRegex(Violation, f"^{rule}$"):
                        standalone(rows, 1, False)
        # Neither a judge that accepted one engine nor one killed by a timeout.
        for status in (0, 124, 137):
            with self.assertRaisesRegex(Violation, "^judge-status$"):
                standalone(report(False), status, False)
        with self.assertRaisesRegex(Violation, "^standalone-cells$"):
            standalone(report(False), 1, True)

    def test_report_lines_are_strict_objects(self):
        lines = [canonical(row) for row in report(False)]
        self.assertEqual(standalone(parse(b"\n".join(lines) + b"\n"), 1, False), 183 - 6)
        for rule, line in [("report-row", b"[]"), ("report-row", b"null"), ("bad-json", b""),
                           ("bad-json", lines[2][:-1]), ("bad-json", b"\xff"),
                           ("duplicate-key", b'{"result":"failed",' + lines[2][1:])]:
            with self.subTest(line=line), self.assertRaisesRegex(Violation, f"^{rule}$"):
                parse(b"\n".join([*lines[:3], line, *lines[3:]]))


if __name__ == "__main__":
    unittest.main()
