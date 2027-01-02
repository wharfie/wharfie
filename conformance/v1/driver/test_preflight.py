"""A standalone engine run passes only for the six roots it cannot supply."""
from copy import deepcopy
import unittest

from contract import Violation, matrix
from preflight import SHARED, standalone


def report(release):
    mode = "release" if release else "instrumented"
    rows = [dict(command="engine", promotion=False), dict(subject="rust", buildMode=mode)]
    for case, trial in sorted(matrix(release, False) - set(SHARED)):
        rows.append(dict(result="pass", case=case, trial=trial, buildMode=mode))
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
                              lambda r: r.append(complete)],
            "other-missing": [drop_and_report,
                              lambda r: r[-2]["missing"].pop(),
                              lambda r: r.pop(-2)],
            "other-ending": [lambda r: r.insert(4, failure), lambda r: r.insert(4, complete)],
            # The judge's list alone is not evidence that the rest passed.
            "standalone-cells": [lambda r: r.pop(2),
                                 lambda r: r.insert(2, deepcopy(r[2])),
                                 lambda r: r.insert(2, dict(r[2], case="root-01", trial="other-engine"))],
            "build-mode": [lambda r: edit(r, 2, buildMode="release")],
            "report-command": [lambda r: edit(r, 0, command="controls"),
                               lambda r: edit(r, 0, promotion=True)],
        }
        for rule, edits in cases.items():
            for number, change in enumerate(edits):
                with self.subTest(rule=rule, edit=number):
                    rows = report(False)
                    change(rows)
                    with self.assertRaises((Violation, KeyError)) as caught:
                        standalone(rows, 1, False)
                    if isinstance(caught.exception, Violation):
                        self.assertEqual(str(caught.exception), rule)
        # Neither a judge that accepted one engine nor one killed by a timeout.
        for status in (0, 124, 137):
            with self.assertRaisesRegex(Violation, "^judge-status$"):
                standalone(report(False), status, False)
        with self.assertRaisesRegex(Violation, "^standalone-cells$"):
            standalone(report(False), 1, True)


if __name__ == "__main__":
    unittest.main()
