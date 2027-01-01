"""Prepare M1 receipt inventories from the reviewed case bundle, before results."""

import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import sys

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
from compare import Rejected, read_input, require, requirements, unique_object


SUITE = Path(__file__).resolve().parents[1]
CASE_SHA = "fafa8ebb54b82c6684818b66de33d005d9ebd6c37cef503826dda741b0fca6bf"
PROFILE = "m1.timer.v1"


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode() + b"\n"


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def bundle():
    """Parse the same bytes we measure. No producer, driver or SDK inputs."""
    vectors = SUITE / "vectors"
    entries = list(vectors.rglob("*"))
    require(not vectors.is_symlink() and not any(p.is_symlink() for p in entries), "bundle-link")
    paths = [p.relative_to(SUITE).as_posix() for p in entries if not p.is_dir()]
    registry = read_input(SUITE / "profiles.json", 1024 * 1024)
    names = json.loads(registry, object_pairs_hook=unique_object)["suiteFiles"]
    require(len(names) == 13 and len(paths) == 19 and "profiles.json" in names
            and all(Path(n).name == n for n in names), "bundle-members")
    files = {}
    digest = hashlib.sha256()
    for name in sorted(names + paths, key=str.encode):
        raw = registry if name == "profiles.json" else read_input(SUITE / name, 1024 * 1024)
        digest.update(name.encode() + b"\0" + str(len(raw)).encode() + b"\0" + raw)
        files[name] = raw
    require(len(files) == 32 and digest.hexdigest() == CASE_SHA, "case-bundle")
    return [json.loads(files[n], object_pairs_hook=unique_object) for n in
            ("profiles.json", "trials.json", "schedules.json", "timer-replay-01.json")]


def expand(recipe, sequences, stack=()):
    for action in recipe:
        if not action.startswith("@"):
            yield action
            continue
        ref = action[1:]
        require(ref in sequences and ref not in stack, "sequence-reference")
        yield from expand(sequences[ref], sequences, (*stack, ref))


def recipe(case, trial, private, schedules, timer):
    """Barrier order, not every observation made while each barrier is held."""
    if trial in schedules["cuts"].get(case, {}):
        return schedules["cuts"][case][trial]
    spec = schedules["probes"].get(case, {})
    if case in ("timer-replay-01", "timer-replay-60"):
        actions = timer["actions"].copy()
        if private and case == timer["case"] and trial == timer["verification"]["trial"]:
            capture = timer["verification"]["capture"]
            pos = actions.index(capture["insertBefore"])
            actions[pos:pos] = capture["actions"]
        return actions
    if case == "evidence-pair-01":
        return timer["verification"]["actions"]
    if case == "lost-start-01" and trial == "after-entry":
        return timer["negative"]["actions"]
    if case == "descriptor-01":
        if trial in spec["contract"]:
            return spec["actions"]
        change = {"valid": "pin-original", "stale-pin": "retain-pin",
                  "changed-handler": "replace-handler"}.get(trial, "pin-mutant")
        return ["fresh", change, "inspect", "check-unchanged"]
    if case == "codec-01":
        if trial.startswith("document-"):
            return ["fresh", trial]
        inspect = ["pin-literal", "inspect", "check-unchanged"]
        canonical = ["canonical"] if private and not trial.startswith("authored-") else []
        actions = ["fresh", *inspect, *canonical]
        if trial in ("order-equivalent", "trailing"):
            actions.extend(inspect + canonical)
        if trial == "bom":
            actions.extend(inspect)  # also test a BOM on the envelope
        return actions
    if case == "identity-01":
        if trial in spec["links"]:
            probe = spec["linkProbe"]
            return probe["source"] + probe["actions"]
        return ["fresh", trial]
    if case == "cli-01":
        return ["fresh", "ordinary-argv"]
    if case == "usage-01":
        return spec["actions"]
    if case == "mapper-01":
        return spec["acceptActions" if trial in spec["accept"] else "refuseActions"]
    if case == "wire-01":
        if trial in spec["directStdout"]:
            return spec["actions"]
        for group in ("failures", "malformed", "mapperFaults"):
            if trial in spec[group]["trials"]:
                return spec[group]["actions"]
    if case == "root-01":
        if trial == "other-revision":
            return spec[trial]["actions"]
        if trial == "first-use-race":
            return ["fresh", "write-A", "queued-both", "one-winner"]
        if trial == "missing":
            return ["fresh", "not-found"]
        initial = "@ready" if trial in ("other-app", "ambiguous") else "fresh"
        return [initial, "wrong-store", "wrong-store"]  # inspect, then start
    finish = ["inspect-completed", "drain", "delete"]
    if case == "settings-01":
        if trial.startswith("takeover-"):
            begin = ["@ready", "worker", "wait-committed", "kill-reap",
                     "replace-B", "settings-refused", "takeover"]
        else:
            begin = ["@ready", "settings-refused", "worker", "wait-committed", "replace-B"]
        return [*begin, *finish, "output"]
    completed = ["@waiting", *finish]
    if case == "consent-01":
        for state in spec["states"]:
            if trial.startswith(state + "-") and trial[len(state)+1:] in spec["argv"]:
                start = completed if state == "present" else ["fresh"]
                return [*start, "consent-refused", "consent-refused", trial]
        if trial == "confirmed-missing":
            return ["fresh", trial]
        if trial == "confirmed-cleanup":
            return [*completed, trial]
        if trial == "redaction":
            return [*completed, "conflict", trial]
        require(private, "unknown-consent")
        return [*completed, "completed-copy"]
    if case == "observation-01":
        actions = [*completed, "completed-copy"]
        if trial in ("missing-start", "changed-start"):
            actions.extend(["@ready", "worker", "kill-reap", "unreleased-copy"])
        return actions
    raise Rejected("missing-recipe")


def judge_controls(profile, matrix, timer):
    """One cell per peer verdict, regardless of the number of isolated faults."""
    controls = matrix["controls"]
    require(list(controls) == profile["judgeControls"], "control-cases")
    subprobes = {
        "same-wrong-answer": [("same-wrong-answer", False, "before"),
                              ("same-wrong-answer", True, "before")],
        "reset-dispatch": [("reset-dispatch", False, leg) for leg in ("before", "after")],
        "mixed-admission": [("mixed-admission", False, timer["admission"]["trial"])],
        "projection-drift": [
            (change, False, probe["at"].split("/")[1])
            for change, probe in zip(("projection-drift", "disposition-drift", "admission-drift"),
                                     timer["projection"]["controls"]["projection-drift"]["subprobes"],
                                     strict=True)
        ],
    }
    rows = []
    for case, trials in controls.items():
        for trial in trials:
            accepted = case == "valid-orderings"
            probes = [] if accepted else subprobes.get(case, [(case, False, "before")])
            rows.append(dict(case=case, trial=trial, seed=1, assertion=None if accepted else trial,
                             variants=[dict(change=c, combined=b, trial=t) for c, b, t in probes]))
    require(len(rows) == matrix["counts"]["controls"] == 22
            and len({(r["case"], r["trial"]) for r in rows}) == 22
            and sum(len(r["variants"]) for r in rows) == 17, "control-count")
    return rows


def prepare(mode):
    require(mode in ("pr", "promotion"), "plan-mode")
    registry, matrix, schedules, timer = bundle()
    profile = registry["profiles"][PROFILE]
    mapping = matrix["qualification"]
    variants = mapping["stagedVariant"]
    require(matrix["seeds"] == [1] and registry["engines"] == ["rust", "blood"]
            and matrix["builds"] == ["instrumented", "release"]
            and set(matrix["cases"]) == set(profile["required"] + profile["promotion"]), "matrix")
    cases = profile["required"] + (profile["promotion"] if mode == "promotion" else [])
    counts = matrix["counts"]["withPromotion" if mode == "promotion" else "required"]
    require(len(set(cases)) == len(cases) == counts["cases"], "case-count")
    members = {}
    seen = set()
    for case in cases:
        columns = matrix["cases"][case]
        require(columns and columns.keys() <= {"both", "instrumented"}, "trial-column")
        for column, trials in columns.items():
            require(trials, "empty-trials")
            for trial in trials:
                variant = variants.get(case + "/" + trial, variants.get(case, variants["default"]))
                delay = timer["promotionDelayMs" if case in profile["promotion"] else "delayMs"]
                group = (trial if variant == "trial" else variant, delay)
                for build in matrix["builds"] if column == "both" else [column]:
                    kind = mapping["buildKind"][build]
                    key = (case, trial, kind)
                    require(key not in seen, "duplicate-cell")
                    seen.add(key)
                    steps = recipe(case, trial, build == "instrumented", schedules, timer)
                    actions = list(expand(steps, schedules["sequences"]))
                    require(actions, "empty-schedule")
                    members.setdefault(group, []).append(dict(
                        caseId=case, buildKind=kind, seed=1, profile=PROFILE, mutants={},
                        schedule=[mapping["trialPrefix"] + trial, *actions]))

    expected = {("ordinary", 2000): (158, 104), ("mapper-timeout", 2000): (1, 1)}
    expected.update({(name, 2000): (1, 1) for name in matrix["cases"]["wire-01"]["both"]})
    if mode == "promotion":
        expected["ordinary", 60000] = (5, 2)
    require(members.keys() == expected.keys() and len(members) == 26 + (mode == "promotion"),
            "partitions")
    require(Counter(k for _, _, k in seen) ==
            {"test": counts["instrumented"], "release": counts["release"]}, "matrix-count")
    inventories = {}
    index = dict(mode=mode, profile=PROFILE, platform=profile["target"], caseBundleSha256=CASE_SHA,
                 controls=judge_controls(profile, matrix, timer), partitions=[])
    for (variant, delay), rows in sorted(members.items()):
        raw = encode(dict(kind="wharfie.qualification.inventory", schemaVersion=1, cases=rows))
        sizes = Counter(key.buildKind for key, _ in requirements(raw))
        require((sizes["test"], sizes["release"]) == expected[variant, delay], "partition-count")
        name = f"{variant}-{delay}.json"
        index["partitions"].append(dict(stagedVariant=variant, delayMs=delay, file=name,
                                        inventorySha256=sha(raw), counts=sizes))
        inventories[name] = raw
    require(len({sha(raw) for raw in inventories.values()}) == len(members), "inventory-digests")
    return index, inventories


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("pr", "promotion"))
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    try:
        index, inventories = prepare(args.mode)
        args.destination.mkdir(mode=0o700)
        for name, raw in inventories.items():
            (args.destination / name).write_bytes(raw)
        index_bytes = encode(index)
        (args.destination / "index.json").write_bytes(index_bytes)
    except (OSError, Rejected, ValueError) as error:
        print("preparation:", error if isinstance(error, Rejected) else "input-output", file=sys.stderr)
        return 1
    print(args.mode, len(inventories), "partitions; index.json SHA-256", sha(index_bytes))
    return 0


if __name__ == "__main__":
    sys.exit(main())
