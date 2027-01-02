"""Bind trusted M1 builds before collection. Check one complete workflow attempt."""

from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory

from compare import (ENGINES, candidate_inputs, compare, distinct_roles, fields, matches, read_input,
                     require, requirements)
from plan import CASE_SHA, bundle, encode, prepare, recipe, sha


def workflow(commit, suite, run, attempt):
    require(matches(commit, "[0-9a-f]{40}"), "candidate")
    require(matches(suite, "[0-9a-f]{64}") and suite != CASE_SHA, "full-suite")
    require(all(type(n) is int and n > 0 for n in (run, attempt)), "workflow-attempt")
    return dict(candidateSha=commit, suiteSha256=suite, platform="linux-glibc-x64",
                runId=f"{run}.{attempt}")


def bind(mode, directory, scope, handlers, stages):
    """All arguments come from trusted preparation, never from a producer report.

    Keep exact inventory and candidate bytes. Each stage describes one variant
    and delay with its own four independently computed primary build records.
    """
    index, files = prepare(mode)
    fields(scope, ("candidateSha", "suiteSha256", "platform", "runId"))
    require(scope["platform"] == index["platform"] and matches(scope["suiteSha256"], "[0-9a-f]{64}")
            and scope["suiteSha256"] != CASE_SHA
            and matches(scope["runId"], r"[1-9][0-9]*\.[1-9][0-9]*"), "workflow-scope")
    expected = {p["file"]: p for p in index["partitions"]}
    require({p.name for p in directory.iterdir()} == {*files, "index.json"}, "plan-members")
    require(read_input(directory / "index.json", 65536) == encode(index), "plan-index")
    fields(handlers, {p["stagedVariant"] for p in expected.values()})
    require(all(matches(h, "[0-9a-f]{64}") for h in handlers.values())
            and len(set(handlers.values())) == len(handlers), "variant-handlers")
    roles = ({CASE_SHA}, {sha(encode(index))}, {scope["suiteSha256"]},
             {p["inventorySha256"] for p in expected.values()}, set(handlers.values()))
    distinct_roles(*roles)
    images = {}
    subjects = {}
    revisions = set()
    for stage in stages:
        fields(stage, ("file", "stagedVariant", "delayMs", "builds"))
        name = stage["file"]
        require(isinstance(name, str) and name in expected, "unknown-partition")
        require(name not in subjects, "duplicate-partition")
        part = expected[name]
        variant = part["stagedVariant"]
        require(stage["stagedVariant"] == variant and type(stage["delayMs"]) is int
                and stage["delayMs"] == part["delayMs"], "misplaced-stage")
        raw = read_input(directory / name, 1024 * 1024)
        require(raw == files[name], "plan-inventory")
        candidate = encode(dict(kind="wharfie.qualification.candidate", schemaVersion=1,
                                **scope, inventorySha256=part["inventorySha256"],
                                handlerSha256=handlers[variant], builds=stage["builds"]))
        require(len(candidate) <= 16384, "candidate-size")
        _, builds = candidate_inputs(candidate, raw, requirements(raw))
        # Each staged variant binds its own source lock. A change of that
        # lock or the authored delay changes the target-free revision.
        current = {b["revisionId"] for b in builds.values()}
        require(current.isdisjoint(revisions), "cross-partition-revision")
        revisions.update(current)
        require(all(b["artifactSha256"] not in handlers.values() for b in builds.values()),
                "handler-as-engine")
        # The driver changes the staged handler or authored delay. The same
        # four engine executables and toolchain records serve every partition.
        for key, build in builds.items():
            pins = build["artifactSha256"], build["toolchainSha256"]
            require(images.setdefault(key, pins) == pins, "cross-partition-build")
        subjects[name] = (raw, candidate)
    require(subjects.keys() == files.keys(), "missing-partition")
    distinct_roles(*roles, {artifact for artifact, _ in images.values()},
                   {tools for _, tools in images.values()})
    return Batch(dict(scope), subjects, index["controls"])


def dispatch(row, name, timer, reset):
    invoke, ack, fire, start, execute = timer["dispatch"]["controls"][name]
    delay = timer["delayMs"]
    shift = ack + delay - fire if reset else 0
    expected = [invoke, ack, fire + shift, start + shift, execute + shift]
    samples = [[fire + shift, delay, None, 5]]
    if not reset and ack < delay:
        samples.insert(0, [ack, delay, delay, None])
    require(encode([row.get("offsets"), row.get("samples")]) == encode([expected, samples]),
            "dispatch-control")


def valid_order(row, trial, schedules, timer):
    if trial.startswith("dispatch-"):
        dispatch(row, trial, timer, False)
        return []
    if trial == "verifier":
        require(row.get("order") == timer["verification"]["actions"], "verifier-order")
        return []
    if trial.startswith("admission-"):
        order = row.get("order")
        require(isinstance(order, list) and all(isinstance(a, dict) for a in order), "race-order")
        # Two barriers precede the only decision. Admission and the reads
        # bracketing inspect all see the same head without an activity entry.
        expected = ([dict(action="fresh")] +
                    [dict(action="peer-mapped", epoch=None, occurrence=1)] * 2 +
                    [dict(action="race-P-Q", winner=int(trial == "admission-q"), mapped=2)] +
                    [dict(action="checkpoint", head=1, epoch=1, entries=0)] * 3 +
                    [dict(action="inspect-ready")])
        actual = [{k: v for k, v in a.items() if k not in ("ms", "clock")} for a in order]
        require(encode(actual) == encode(expected), "race-order")
        require(encode(row.get("transactions")) == encode([1]), "writer-order")
        return schedules["cuts"]["admission-01"]["conflict-race"]
    leg, writer = trial.split("-")
    # These two synthetic writers have fixed groupings. A real candidate
    # can also combine just the fire and claim in a single decision.
    groups = {"separate": [1, 2, 3, 4, 5, 6, 7, 8], "combined": [1, 2, 3, 4, 5, 5, 5, 6]}
    require(encode(row.get("transactions")) == encode(groups[writer]), "writer-order")
    return recipe("timer-replay-01", leg, True, schedules, timer)


def check_controls(expected, rows):
    """Consume the pass, caught and retimed exercise rows of the standalone judge.

    #500 checks the envelope, producer and artifact before selecting these rows.
    Match the caught assertion independently of the pass row's variant summary.
    """
    _, _, schedules, timer = bundle()
    pending = {(c["case"], c["trial"]): c for c in expected}
    wanted = Counter()
    for control in expected:
        for v in control["variants"]:
            wanted[encode([control["case"], control["trial"], v["change"],
                           v["combined"], v["trial"], True, True])] += 1
    for name, assertion in (("wrong-cut", "cut-key"), ("short-capture", "short-frame")):
        wanted[encode([name, assertion, name, False, "before", False, True])] += 1
    resets = {"dispatch-before", "dispatch-after"}
    caught = Counter()
    for row in rows:
        require(isinstance(row, dict), "control-row")
        if row.get("result") == "caught":
            caught[encode([row.get(k) for k in
                          ("control", "assertion", "change", "combined", "timing", "matrix",
                           "isolated")])] += 1
            continue
        if row.get("result") == "exercise":
            leg = row.get("timing")
            require(isinstance(leg, str) and leg in resets
                    and row.get("assertion") == "original-dispatch", "reset-control")
            resets.remove(leg)
            dispatch(row, leg, timer, True)
            continue
        case, trial = row.get("case"), row.get("trial")
        require(row.get("result") == "pass" and type(row.get("seed")) is int
                and row["seed"] == 1 and isinstance(case, str) and isinstance(trial, str)
                and (case, trial) in pending, "control-key")
        control = pending.pop((case, trial))
        require(row.get("assertion") == control["assertion"], "control-assertion")
        variants = row.get("variants", [])
        require(isinstance(variants, list) and all(isinstance(v, dict) for v in variants),
                "control-variants")
        observed = []
        for v in variants:
            require(matches(v.get("descriptorSha256"), "[0-9a-f]{64}"), "control-descriptor")
            observed.append({key: v.get(key) for key in ("change", "combined", "trial")})
        require(encode(observed) == encode(control["variants"]), "control-variants")
        steps = valid_order(row, trial, schedules, timer) if case == "valid-orderings" else []
        require(row.get("schedule") == ["trial:" + trial, *steps]
                and row.get("actions", []) == steps, "control-schedule")
    require(not pending and not resets and caught == wanted, "control-coverage")


class Batch:
    """A prepared set of comparator inputs. No receipt can select its own scope."""

    def __init__(self, scope, subjects, controls):
        self.scope = scope
        self.subjects = subjects
        self.controls = controls

    def check(self, control_scope, control_rows, partitions):
        require(control_scope == self.scope, "control-scope")
        check_controls(self.controls, control_rows)
        paths = {}
        for name, path in partitions:
            require(name in self.subjects, "unknown-partition")
            require(name not in paths, "duplicate-partition")
            paths[name] = path
        require(paths.keys() == self.subjects.keys(), "missing-partition")
        total = 0
        with TemporaryDirectory() as directory:
            inventory, candidate = (Path(directory) / n for n in ("inventory", "candidate"))
            for name, (raw, manifest) in self.subjects.items():
                inventory.write_bytes(raw)
                candidate.write_bytes(manifest)
                count = compare(inventory, candidate, paths[name])
                require(count == len(ENGINES) * len(requirements(raw)), "partition-coverage")
                total += count
        return total
