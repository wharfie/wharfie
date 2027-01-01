"""Compare independent driver receipts with a trusted inventory and candidate."""

import hashlib
import json
import os
import re
import stat
import sys
from collections import namedtuple
from contextlib import contextmanager


ENGINES = ("rust", "blood")
SHARED = ("candidateSha", "suiteSha256", "inventorySha256", "handlerSha256",
          "platform", "runId")
BUILD = ("revisionId", "artifactSha256", "toolchainSha256")
TRIAL = ("buildKind", "profile", "caseId", "seed", "schedule")
Trial = namedtuple("Trial", TRIAL)
RESULT = (*SHARED, *BUILD, *TRIAL, "engine", "mutantId", "status", "failedAssertion")
RESULT_LIMIT = 8 * 1024


class Rejected(Exception):
    """Only fixed diagnostics and schema field names may reach stderr."""


def require(condition, reason):
    if not condition:
        raise Rejected(reason)


@contextmanager
def regular_file(path):
    # A FIFO must not turn a bounded read into an unbounded wait.
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as stream:
        require(stat.S_ISREG(os.fstat(fd).st_mode), "not-regular-file")
        yield stream


def unique_object(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs), "duplicate-field")
    return obj


def number(text):
    # No -0, float/exponent spellings, nonfinite or lossy integers.
    require(re.fullmatch("[0-9]{1,16}", text), "invalid-number")
    value = int(text)
    require(value < 2**53, "invalid-number")
    return value


def fields(obj, names):
    require(isinstance(obj, dict) and obj.keys() == set(names), "invalid-fields")


def document(raw, kind, names):
    try:
        obj = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_object,
                         parse_int=number, parse_float=number, parse_constant=number)
    except (ValueError, RecursionError):
        raise Rejected("invalid-json") from None
    fields(obj, ("schemaVersion", "kind", *names))
    version = obj["schemaVersion"]
    require(type(version) is int and version == 1, "wrong-version")
    require(obj["kind"] == "wharfie.qualification." + kind, "wrong-kind")
    return obj


def read_input(path, limit):
    with regular_file(path) as stream:
        raw = stream.read(limit + 1)
    require(len(raw) <= limit, "input-too-large")
    return raw


def matches(value, pattern):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def token(value):
    return matches(value, "[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}")


def trial(row):
    require(row["buildKind"] in ("test", "release"), "invalid-build-kind")
    require(token(row["profile"]) and token(row["caseId"]), "invalid-case")
    seed, schedule = row["seed"], row["schedule"]
    require(seed is None or type(seed) is int, "invalid-seed")
    if schedule is not None:
        require(isinstance(schedule, list) and 1 <= len(schedule) <= 32
                and all(map(token, schedule)), "invalid-schedule")
        schedule = tuple(schedule)
    return Trial(row["buildKind"], row["profile"], row["caseId"], seed, schedule)


def requirements(raw):
    cases = document(raw, "inventory", ("cases",))["cases"]
    require(isinstance(cases, list) and cases, "invalid-inventory")
    expected = {}
    for case in cases:
        fields(case, (*TRIAL, "mutants"))
        key = trial(case)
        require((key, None) not in expected, "duplicate-case")
        # A named negative control can never replace the positive trial.
        expected[key, None] = None
        mutants = case["mutants"]
        require(isinstance(mutants, dict), "invalid-mutants")
        require(len(expected) + len(mutants) <= 2048, "inventory-too-large")
        for mutant, assertion in mutants.items():
            require(token(mutant) and token(assertion), "invalid-mutants")
            expected[key, mutant] = assertion
    return expected


def distinct_roles(*roles):
    """A toolchain can recur within its role; it cannot stand in for an image."""
    seen = set()
    for pins in roles:
        require(seen.isdisjoint(pins), "digest-role")
        seen.update(pins)


def candidate_inputs(raw, inventory, expected):
    candidate = document(raw, "candidate", (*SHARED, "builds"))
    require(matches(candidate["candidateSha"], "[0-9a-f]{40}"), "invalid-candidate")
    for name in ("suiteSha256", "handlerSha256"):
        require(matches(candidate[name], "[0-9a-f]{64}"), "invalid-digest")
    require(candidate["inventorySha256"] == hashlib.sha256(inventory).hexdigest(),
            "wrong-inventorySha256")
    require(token(candidate["platform"]) and token(candidate["runId"]), "invalid-scope")

    kinds = {case.buildKind for case, _ in expected}
    required = {(engine, kind) for engine in ENGINES for kind in kinds}
    require(isinstance(candidate["builds"], list), "invalid-builds")
    builds = {}
    for build in candidate["builds"]:
        fields(build, ("engine", "buildKind", *BUILD))
        engine, kind = build["engine"], build["buildKind"]
        require(engine in ENGINES and token(kind) and (engine, kind) in required,
                "extra-build")
        require((engine, kind) not in builds, "duplicate-build")
        # 32 bytes in canonical unpadded base64url, including zero pad bits.
        require(matches(build["revisionId"], "wrv1_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]"),
                "invalid-revision")
        for name in ("artifactSha256", "toolchainSha256"):
            require(matches(build[name], "[0-9a-f]{64}"), "invalid-digest")
        require(build["artifactSha256"] != candidate["handlerSha256"], "handler-as-engine")
        for other in builds.values():
            require(build["artifactSha256"] != other["artifactSha256"], "shared-artifact")
            if engine != other["engine"]:
                require(build["revisionId"] != other["revisionId"], "shared-revision")
                require(build["toolchainSha256"] != other["toolchainSha256"],
                        "shared-toolchain")
        builds[engine, kind] = build
    require(builds.keys() == required, "missing-build")
    distinct_roles({candidate["suiteSha256"]}, {candidate["inventorySha256"]},
                   {candidate["handlerSha256"]}, {b["artifactSha256"] for b in builds.values()},
                   {b["toolchainSha256"] for b in builds.values()})
    return candidate, builds


def verdict(row, expected_failure):
    status = row["status"]
    for failure in ("skipped", "unsupported", "timeout", "failed"):
        require(status != failure, failure)
    require(status in ("passed", "assertion-failed"), "invalid-status")
    if expected_failure is None:
        require(status == "passed", "unexpected-assertion")
    else:
        require(status == "assertion-failed", "mutant-passed")
    require(row["failedAssertion"] == expected_failure, "wrong-assertion")


def compare(inventory_path, candidate_path, results_path):
    inventory = read_input(inventory_path, 1024 * 1024)
    expected = requirements(inventory)
    candidate, builds = candidate_inputs(
        read_input(candidate_path, 16 * 1024), inventory, expected
    )
    seen = {engine: set() for engine in ENGINES}
    with regular_file(results_path) as stream:
        while raw := stream.readline(RESULT_LIMIT + 1):
            require(len(raw) <= RESULT_LIMIT, "result-too-large")
            row = document(raw, "result", RESULT)
            for name in SHARED:
                require(row[name] == candidate[name], "wrong-" + name)
            engine, mutant = row["engine"], row["mutantId"]
            require(engine in ENGINES, "wrong-engine")
            require(mutant is None or token(mutant), "invalid-mutant")
            key = trial(row), mutant
            if key not in expected:
                known = any(case.caseId == row["caseId"] for case, _ in expected)
                raise Rejected("wrong-scope" if known else "extra-result")
            build = builds[engine, row["buildKind"]]
            if any(other["engine"] != engine and
                   other["artifactSha256"] == row["artifactSha256"]
                   for other in builds.values()):
                raise Rejected("substituted-engine")
            for name in BUILD:
                require(row[name] == build[name], "wrong-" + name)
            require(key not in seen[engine], "duplicate-result")
            verdict(row, expected[key])
            seen[engine].add(key)
    require(all(seen.values()), "missing-engine")
    require(all(keys == expected.keys() for keys in seen.values()), "missing-case")
    return sum(map(len, seen.values()))


def main(args):
    if len(args) != 3:
        print("usage: compare.py INVENTORY CANDIDATE RESULTS", file=sys.stderr)
        return 2
    try:
        count = compare(*args)
    except Rejected as error:
        print(f"qualification: {error}", file=sys.stderr)
        return 1
    except OSError:
        print("qualification: input-error", file=sys.stderr)
        return 1
    print(f"matched {count} results")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
