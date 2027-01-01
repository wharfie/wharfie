"""Cross-check inherited coordinates and partition counterexamples, not a #500 inventory."""

import re
from collections import Counter
from dataclasses import dataclass, replace
from hashlib import sha256

from codec import canonical, decode, rejects, require
from identities import M1, answer, revision


def expand(schedules, actions, stack=()):
    result = []
    for action in actions:
        if action.startswith("@"):
            name = action[1:]
            require(name in schedules["sequences"] and name not in stack, "cut-reference")
            result.extend(expand(schedules, schedules["sequences"][name], (*stack, name)))
        else:
            result.append(action)
    return result


@dataclass(frozen=True)
class Binding:
    """Private projection of the sample's trusted inputs, not a receipt."""

    engine: str
    key: tuple
    stage: tuple
    revision_id: str
    inventory: str
    scope: tuple


def check_matrix(engines, profile, matrix, manifest, schedules):
    gate = matrix["qualification"]
    require(engines == ["rust", "blood"] and matrix["seeds"] == [1]
            and matrix["builds"] == ["instrumented", "release"]
            and manifest["profile"] == "m1.timer.v1" and profile["target"] == "linux-glibc-x64",
            "m1-scope")
    require(gate == dict(buildKind=dict(instrumented="test", release="release"), trialPrefix="trial:",
                         partitionBy=["stagedVariant", "handlerSha256", "delayMs"],
                         common=["candidateSha", "suiteSha256", "platform", "runId"],
                         uniquePerPartition="inventorySha256", buildKey=["engine", "buildKind"],
                         mutants={}, positive=dict(mutantId=None, status="passed", failedAssertion=None),
                         judgeControls="once-per-suite-and-seed"), "m1-qualification")

    cases = matrix["cases"]
    required = profile["required"]
    promoted = required + profile["promotion"]
    require(profile["promotion"] == ["timer-replay-60"] and len(set(promoted)) == len(promoted)
            and cases.keys() == set(promoted), "m1-cases")
    cells = set()
    for phase, names, counts in [("required", required, (20, 127, 179, 612)),
                                 ("withPromotion", promoted, (21, 129, 184, 626))]:
        previous = cells
        cells = set()
        for case in names:
            columns = cases[case]
            require(columns and columns.keys() <= {"both", "instrumented"} and all(columns.values()),
                    "m1-columns")
            for column, trials in columns.items():
                builds = matrix["builds"] if column == "both" else ["instrumented"]
                for trial in trials:
                    for build in builds:
                        key = (gate["buildKind"][build], case, gate["trialPrefix"] + trial)
                        require(key not in cells, "m1-duplicate")
                        cells.add(key)
        release = sum(kind == "release" for kind, _, _ in cells)
        actual = (len(names), release, len(cells) - release, len(engines) * len(cells))
        require(actual == counts and previous < cells and matrix["counts"][phase] == dict(
            cases=actual[0], release=actual[1], instrumented=actual[2]), "m1-cells")

    # A total alone misses a build swap, e.g. moving delayed-reporter back
    # behind a private barrier and putting stale-head on release instead.
    require(cases["stale-owner-01"] == dict(both=["delayed-reporter"], instrumented=[
        "takeover-first", "fire-first", "stale-attempt", "stale-generation", "stale-fence", "stale-head"]),
        "reporter-builds")
    negatives = {path.stem for path in (M1 / "vectors/reject").glob("*.raw")}
    wire = schedules["probes"]["wire-01"]
    wire_trials = set(wire["directStdout"])
    for group in ("failures", "malformed", "mapperFaults"):
        wire_trials.update(wire[group]["trials"])
    require(negatives <= set(cases["codec-01"]["both"])
            and wire_trials == set(cases["wire-01"]["both"])
            and "conflict-race" in cases["admission-01"]["both"]
            and "before" in cases["timer-replay-01"]["both"], "both-builds")
    lengths = {}
    for case, trials in schedules["cuts"].items():
        for trial, actions in trials.items():
            require(("test", case, "trial:" + trial) in cells, "cut-cell")
            lengths[case, trial] = len(expand(schedules, actions))
    require(max(lengths.values()) == lengths["drain-01", "interrupted"] == 30, "cut-length")
    rejects("cut-reference", expand, schedules, ["@missing"])
    rejects("cut-reference", expand, {"sequences": {"a": ["@b"], "b": ["@a"]}}, ["@a"])

    controls = matrix["controls"]
    valid = controls["valid-orderings"]
    peers = {"before-separate", "before-combined", "after-separate", "after-combined", "verifier",
             "dispatch-before", "dispatch-after", "admission-p", "admission-q"}
    first_failure = {
        "duplicate-entry": "entry-bijection", "reset-timer": "original-due",
        "forged-replay": "creation-replay", "same-wrong-answer": "fingerprint-b",
        "accept-all": "evidence-foreign", "reject-all": "evidence-match", "attempt-id-only": "evidence-fence",
        "leaked-fence": "redaction", "swapped-history": "history-order", "projection-drift": "projection",
        "session-drift": "authority-session", "reset-dispatch": "original-dispatch",
        "mixed-admission": "admission-winner",
    }
    require(profile["judgeControls"] == list(controls) and set(valid) == peers and len(valid) == 9
            and controls.keys() == first_failure.keys() | {"valid-orderings"}
            and all(controls[name] == [reason] for name, reason in first_failure.items())
            and matrix["counts"]["controls"] == len(valid) + len(first_failure) == 22, "m1-controls")
    partition_examples(engines, cells, manifest, schedules)
    print("M1 per engine: 127 + 179 = 306; promotion 129 + 184 = 313; judge once: 9 + 13 = 22")


def partition_examples(engines, cells, manifest, schedules):
    # Small synthetic slice. Independent primary locks; no executable bytes
    # or qualification receipts. A refusal's changed subject is not its stage.
    probes = schedules["probes"]
    root = probes["root-01"]["other-revision"]
    require((manifest["delayMs"], manifest["promotionDelayMs"], root["delayMs"]) == (2000, 60000, 60000)
            and root["actions"] == ["@ready", "pin-delay", "inspect", "start-Q", "check-unchanged"]
            and root["mapperLaunchesAfterPin"] == 0, "primary-delay")
    samples = [
        ("ordinary", 2000, "root-01", "other-revision", root["actions"]),
        ("ordinary", 2000, "timer-replay-01", "before", manifest["actions"]),
        ("ordinary", 60000, "timer-replay-60", "before", manifest["actions"]),
        ("timeout", 2000, "mapper-01", "timeout", probes["mapper-01"]["refuseActions"]),
        ("effect", 2000, "wire-01", "effect", probes["wire-01"]["malformed"]["actions"]),
        ("request", 2000, "wire-01", "effect-request", probes["wire-01"]["malformed"]["actions"]),
    ]
    for trial in ("stale-attempt", "stale-head"):
        samples.append(("ordinary", 2000, "stale-owner-01", trial, schedules["cuts"]["stale-owner-01"][trial]))

    # The last two have identical action lists, build and case. Their first
    # tokens must differ. Promotion instead keeps the handler, changing delay.
    expected = {}
    for variant, delay, case, trial, actions in samples:
        handler = sha256(variant.encode()).hexdigest()
        stage = (variant, handler, delay)
        for kind in (["test"] if case == "stale-owner-01" else ["test", "release"]):
            concrete = expand(schedules, actions)
            if (case, trial, kind) == ("timer-replay-01", "before", "test"):
                hook = manifest["verification"]["capture"]
                at = concrete.index(hook["insertBefore"])
                concrete[at:at] = hook["actions"]
            schedule = ("trial:" + trial, *concrete)
            require(1 < len(schedule) <= 32 and all(re.fullmatch(
                r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}", token) for token in schedule), "schedule-key")
            key = (kind, case, schedule)
            require((kind, case, schedule[0]) in cells and key not in expected, "trial-key")
            expected[key] = stage

    def primary(engine, kind, stage):
        variant, handler, delay = stage
        doc = decode((M1 / "descriptor.json").read_bytes())
        doc["engine"] = engine
        doc["payloads"]["handler"] = dict(bytes=len(variant.encode()), sha256=handler)
        doc["inputs"]["source"] = sha256(("source:" + variant).encode()).hexdigest()
        doc["inputs"]["runtime"] = sha256(f"runtime:{engine}:{kind}".encode()).hexdigest()
        doc["contract"]["workflows"]["check"]["steps"][1]["delayMs"] = delay
        return answer("revision", "revision", revision(doc))[0]["id"]

    # Exact inventory bytes are shared between engines. The qualification
    # run/attempt is common across partitions, unlike the inventory digest.
    stages = set(expected.values())
    members = {}
    for stage in stages:
        cases = [dict(buildKind=kind, profile="m1.timer.v1", caseId=case, seed=1,
                      schedule=list(schedule), mutants={})
                 for (kind, case, schedule), assigned in expected.items() if assigned == stage]
        raw = canonical(dict(schemaVersion=1, kind="wharfie.qualification.inventory", cases=cases)) + b"\n"
        members[stage] = sha256(raw).hexdigest()
    require(len(set(members.values())) == len(stages), "inventory-collision")
    builds = {(engine, key[0], stage) for engine in engines for key, stage in expected.items()}
    revisions = {build: primary(*build) for build in builds}

    # Check multiplicity as well as the union, even when both engines make
    # the identical error.
    scope = ("a" * 40, "b" * 64, "linux-glibc-x64", "fixture:1")

    def verify(rows):
        require(Counter((row.engine, row.key) for row in rows)
                == Counter((engine, key) for engine in engines for key in expected), "partition-union")
        for row in rows:
            stage = expected[row.key]
            require(row.stage == stage and row.revision_id == revisions[row.engine, row.key[0], stage]
                    and row.inventory == members[stage] and row.scope == scope, "partition-input")

    rows = [Binding(engine, key, stage, revisions[engine, key[0], stage], members[stage], scope)
            for engine in engines for key, stage in expected.items()]
    verify(rows)
    rejects("partition-union", verify, rows[:-1] + [rows[0]])
    rejects("partition-union", verify, rows[:-1])
    rejects("partition-union", verify, rows + [rows[0]])
    for i, other in enumerate(("c" * 40, "d" * 64, "linux-glibc-arm64", "fixture:2")):
        changed = scope[:i] + (other,) + scope[i + 1:]
        rejects("partition-input", verify, [replace(rows[0], scope=changed), *rows[1:]])
    rejects("partition-input", verify, [replace(rows[0], revision_id=rows[1].revision_id), *rows[1:]])
    test, release = (row for row in rows if row.engine == "rust" and row.key[1] == "timer-replay-01")
    require(test.key[2] != release.key[2], "capture-schedule")
    rejects("partition-union", verify, [
        replace(row, key=("test", row.key[1], release.key[2])) if row == test else row for row in rows])
    # Relabel both engines' refusal using the 60 s probe's revision. Also
    # exchange otherwise valid, equal-size wire partitions without losing a cell.
    long = next(stage for stage in expected.values() if stage[2] == 60000)
    wire = {key[2][0]: stage for key, stage in expected.items() if key[1] == "wire-01"}
    rejects("partition-input", verify, [
        replace(row, revision_id=revisions[row.engine, row.key[0], long]) if row.key[1] == "root-01" else row
        for row in rows])
    rejects("partition-input", verify, [
        replace(row, inventory=members[long]) if row.key[1] == "root-01" else row for row in rows])
    swapped = []
    for row in rows:
        kind, case, schedule = row.key
        if case == "wire-01":
            stage = wire["trial:effect" if schedule[0] == "trial:effect-request" else "trial:effect-request"]
            row = replace(row, stage=stage, revision_id=revisions[row.engine, kind, stage], inventory=members[stage])
        swapped.append(row)
    rejects("partition-input", verify, swapped)
