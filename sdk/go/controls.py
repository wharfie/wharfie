"""Show that the SDK's tests can fail: controls.py DIRECTORY. Each control changes one guard in a copy
of the sources. Every test it names must pass before the change and fail after it."""

from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys


SDK = Path(__file__).resolve().parent
ROOT = Path(sys.argv[1]).resolve()
JSON, APP, HANDLER, ATTEMPT = "json.go", "app.go", "handler.go", "attempt.go"
COMPILER = "example/compiler/main.go"

ZERO = "TestBlockedAtZeroBytes/"
IDS = ("revisionId", "runId", "invocationId", "attemptId")


def tests(parent, *names):
    return [f"{parent}/{name}" for name in names]


def ids(*shapes):
    return tests("TestStartRefuses", *(f"{key}-{shape}" for key in IDS for shape in shapes))


def off(condition):
    """Return a condition and a version of it that never holds but still compiles."""
    return condition, f"({condition}) && false"


# Name, file, text, its replacement and the tests that must fail.
CONTROLS = [
    # Strict JSON.
    ("repeated-key", JSON, "_, repeated := object[key]; repeated", "_, repeated := object[key]; repeated && false",
     [*tests("TestDecodeRefuses", "repeated-key", "escaped-key"), "TestMarshalRefuses/repeated-key",
      *tests("TestCompile", "repeated", "repeated-escape", "repeated-deep")]),
    ("not-utf8", JSON, "!utf8.Valid(data) || ", "", ["TestDecodeRefuses/not-utf8"]),
    ("one-value", JSON, " || !json.Valid(data)", "", ["TestDecodeRefuses/two-values"]),
    ("surrogates", JSON, "half, _ := escapes(data); half", "half, _ := escapes(data); half && false",
     tests("TestDecodeRefuses", "high-surrogate", "low-surrogate", "two-highs", "surrogate-key")),
    ("repaired-text", JSON, "_, replaced := escapes(data); replaced",
     "_, replaced := escapes(data); replaced && false",
     [*tests("TestMarshalRefuses", "not-utf8", "not-utf8-key"), "TestMapper/not-utf8"]),
    ("depth", JSON, *off("depth == 0"), ["TestDecodeRefuses/depth"]),
    ("rounded", JSON, *off("digits != shortest || exponent != power"),
     tests("TestDecodeRefuses", "rounded", "rounded-fraction", "underflow")),
    ("negative-zero", JSON, 'if negative {\n\t\t\treturn 0, errors.New("a number is -0")',
     'if negative && false {\n\t\t\treturn 0, errors.New("a number is -0")',
     [*tests("TestDecodeRefuses", "zero", "zero-spelling"), "TestMarshalRefuses/negative-zero",
      "TestMapper/negative-zero"]),
    ("unsafe-integer", JSON, *off("value > maxInteger"),
     [*tests("TestDecodeRefuses", "unsafe-integer", "unsafe-exponential"),
      "TestMarshalRefuses/unsafe-integer", "TestMapper/integer-over"]),
    ("exponent-spelling", JSON, 'strings.Replace(spelling, "e-0", "e-", 1)', "spelling",
     ["TestDecodeKeeps"]),
    ("index-order", JSON, *off("a.index != b.index"), ["TestCanonical"]),
    ("utf16-order", JSON, "slices.Compare(a.units, b.units)", "strings.Compare(a.key, b.key)",
     ["TestCanonical"]),
    ("frame-size", JSON, "size := len(out) - 4\n\tif size > maxBytes", "size := len(out) - 4\n\tif false",
     [*tests("TestLimits", "log-size", "result-size"), "TestMapper/bytes-over"]),
    ("frame-length", JSON, "Uint32(data)\n\tif size > maxBytes", "Uint32(data)\n\tif false",
     ["TestStartRefuses/length", "TestDecidedBeforeTheActivity/length"]),
    ("exact-fields", JSON, *off("!known"),
     tests("TestUnmarshalRefuses", "case", "case-untagged", "case-nested", "case-list", "case-map",
           "case-embedded", "integer-key")),
    ("unknown-fields", JSON, "\tdecoder.DisallowUnknownFields()\n", "",
     ["TestUnmarshalRefusesAmbiguousFields"]),
    ("null", JSON, *off("kind != reflect.Interface && kind != reflect.Map && kind != reflect.Slice"),
     [*tests("TestUnmarshalRefuses", "null-string", "null-struct"), "TestOutcomes/input"]),
    ("float32", JSON, *off("short != tree"), ["TestUnmarshalRefuses/float32"]),
    ("array-length", JSON, *off("kind == reflect.Array && len(tree) != t.Len()"),
     tests("TestUnmarshalRefuses", "short-array", "long-array")),
    ("integer-key", JSON, "plainKey(key, t.Key())", "true", ["TestUnmarshalRefuses/integer-key"]),
    # Declarations.
    ("nil-step", APP, "if step == nil {", "if false {", ["TestDescribeRefuses/nil-step"]),
    ("id-size", APP, " || len(id) > 63", "", ["TestCheckRefuses/app-id-64"]),
    ("id-words", APP, 'word == "" || ', "", ["TestCheckRefuses/app-id"]),
    ("id-letters", APP, ' || strings.Trim(word, "abcdefghijklmnopqrstuvwxyz0123456789") != ""', "",
     ["TestCheckRefuses/app-id-letters"]),
    ("descriptor-size", APP, *off("len(descriptor) > maxBytes"), ["TestDescriptorLimit"]),
    ("profile", APP, "!ok || !reflect.DeepEqual(got, value)", "(!ok || !reflect.DeepEqual(got, value)) && false",
     tests("TestCheckRefuses", "profile", "capability")),
    ("contract-fields", APP, *off("!closed(fields, slices.AppendSeq(authored, maps.Keys(profile)))"),
     ["TestCheckRefuses/extra"]),
    ("app-id", APP, 'id, _ := fields["appId"].(string); !validID(id)',
     'id, _ := fields["appId"].(string); !validID(id) && false', ["TestCheckRefuses/app-id"]),
    ("activity-id", APP, "!validID(id) || len(activities) > 0", "len(activities) > 0",
     ["TestCheckRefuses/activity-id"]),
    ("activity-order", APP, " || len(activities) > 0 && id <= activities[len(activities)-1]", "",
     tests("TestCheckRefuses", "activity-order", "activity-twice")),
    ("activity-count", APP, *off("len(activities) < 1 || len(activities) > maxItems"),
     ["TestCheckRefuses/activities-65"]),
    ("workflow-count", APP, *off("len(workflows) < 1 || len(workflows) > maxItems"),
     tests("TestCheckRefuses", "workflows-65", "workflows-none")),
    ("workflow-id", APP, 'if !validID(id) {\n\t\t\treturn fmt.Errorf("workflow',
     'if false {\n\t\t\treturn fmt.Errorf("workflow', ["TestCheckRefuses/workflow-id"]),
    ("plan-fields", APP, '!closed(plan, []string{"steps"}) || ', "", ["TestCheckRefuses/plan-extra"]),
    ("step-count", APP, " || len(steps) < 1 || len(steps) > maxItems", "",
     ["TestCheckRefuses/steps-65", "TestDescribeRefuses/no-step"]),
    ("step-id", APP, "!validID(id) || slices.Contains(earlier, id)", "slices.Contains(earlier, id)",
     ["TestCheckRefuses/step-id"]),
    ("step-twice", APP, "!validID(id) || slices.Contains(earlier, id)", "!validID(id)",
     ["TestCheckRefuses/step-twice"]),
    ("step-fields", APP, *off("!closed(fields, names)"), ["TestCheckRefuses/step-extra"]),
    ("step-activity", APP, '!slices.Contains(activities, name)', "!slices.Contains(activities, name) && false",
     ["TestCheckRefuses/step-activity"]),
    ("step-input", APP, *off('!validInput(fields["input"], earlier)'),
     [*tests("TestCheckRefuses", "input-itself", "input-extra", "literal-65"),
      "TestDescribeRefuses/no-input"]),
    ("literal-levels", APP, ' && within(fields["value"], maxNesting)', "", ["TestCheckRefuses/literal-65"]),
    ("earlier-step", APP, " && slices.Contains(earlier, step)", " && (slices.Contains(earlier, step) || true)",
     ["TestCheckRefuses/input-itself"]),
    ("signal", APP, *off("!slices.Contains(capabilities, any(kind))"),
     ["TestDescribeRefuses/signal", "TestCheckUsesCapabilities"]),
    ("timeout", APP, 'slices.Contains(capabilities, any("deadline"))', "true",
     ["TestDescribeRefuses/timeout", "TestCheckUsesCapabilities"]),
    ("delay", APP, *off('!positive(fields["delayMs"])'),
     ["TestCheckRefuses/delay", "TestDescribeRefuses/no-delay"]),
    # Roles.
    ("mapper-levels", HANDLER, *off("!within(tree, maxNesting)"), ["TestMapper/levels-65"]),
    ("recover", HANDLER, "func guard(run func()) bool {\n",
     "func guard(run func()) bool {\n\trun()\n\treturn true\n}\n\nfunc unused(run func()) bool {\n",
     ["TestMapper/panic", "TestActivityProcess/panic"]),
    ("abort", HANDLER, '\tdebug.SetTraceback("crash")\n', "",
     tests("TestMapper", "goroutine", "fatal")),
    ("close-on-exec", HANDLER, "\t\tsyscall.CloseOnExec(own)\n", "", ["TestActivityProcess/child"]),
    ("private-pipes", HANDLER, "return own, syscall.Dup2(instead, fd)", "return own, nil",
     ["TestActivityProcess/stray", "TestMapper/print"]),
    ("arguments", HANDLER, *off("len(args) > 0"), ["TestRoles/activity-arguments"]),
    # The start.
    ("start-fields", ATTEMPT, '!closed(tree, keys) || !envelope(fields, "start")', '!envelope(fields, "start")',
     ["TestStartRefuses/extra"]),
    ("envelope", ATTEMPT, '!envelope(fields, "start") || ', "",
     tests("TestStartRefuses", "protocol", "version", "type")),
    ("id-prefix", ATTEMPT, "return ok && len(digest)", "return (ok || true) && len(digest)", ids("bare")),
    ("id-length", ATTEMPT, "len(digest) == hashLength", "len(digest) > 0", ids("short", "long")),
    ("id-alphabet", ATTEMPT, 'strings.Trim(digest, hashAlphabet) == ""', "true", ids("alphabet")),
    ("id-order", ATTEMPT, 'hash(fields["runId"], "wfr_", &call.RunID)',
     'hash(fields["invocationId"], "wfi_", &call.RunID)', ["TestCallHasTheHostsIDs"]),
    ("activity-name", ATTEMPT, " || !validID(activity)", "", ["TestStartRefuses/activity"]),
    ("fence", ATTEMPT, *off("len(fence) < 1 || len(fence) > 512"),
     tests("TestStartRefuses", "fence-empty", "fence-long")),
    ("input-levels", ATTEMPT, ' || !within(fields["input"], maxNesting)', "",
     ["TestStartRefuses/input-levels"]),
    ("caller", ATTEMPT, 'string(canonical(nil, fields["caller"])) != `{"metadata":{}}`', "false",
     ["TestStartRefuses/caller"]),
    ("due", ATTEMPT, *off("!positive(due)"), ["TestStartRefuses/deadline"]),
    # Who decides.
    ("before-entry", ATTEMPT, "ready := !a.broken && !a.cancelled && !a.expired()", "ready := true",
     tests("TestDecidedBeforeTheActivity", "cancel", "expired", "expired-cancel", "garbage")),
    ("cancel-fields", ATTEMPT,
     'closed(tree, []string{"protocol", "protocolVersion", "type", "attemptId", "reason"}) &&', "",
     ["TestDecidedBeforeTheActivity/extra"]),
    ("cancel-envelope", ATTEMPT, 'envelope(fields, "cancel") && ', "", ["TestDecidedBeforeTheActivity/version"]),
    ("cancel-attempt", ATTEMPT, 'fields["attemptId"] == a.id && ', "", ["TestDecidedBeforeTheActivity/foreign"]),
    ("cancel-reason", ATTEMPT, ' && validError(fields["reason"])', "", ["TestDecidedBeforeTheActivity/reason"]),
    ("after-cancel", ATTEMPT, "if a.broken || len(a.inbox) == 0", "if a.broken || a.cancelled || len(a.inbox) == 0",
     ["TestInterruptions/extra-after-cancel"]),
    ("extra-after-frame", ATTEMPT, "len(a.inbox) == 4+len(request) && ", "", ["TestDecidedBeforeTheActivity/twice"]),
    ("flood", ATTEMPT, " && len(a.inbox) <= 4+maxBytes", "", ["TestPullIsBounded"]),
    ("result-after-cancel", ATTEMPT, "case a.cancelled:", "case a.cancelled && reply == nil:",
     [ZERO + "result-cancel", ZERO + "result-late-cancel"]),
    ("result-after-deadline", ATTEMPT, 'case a.expired():', "case a.expired() && reply == nil:",
     [ZERO + "result-deadline", ZERO + "log-deadline", "TestInterruptions/deadline"]),
    ("partial-cancel", ATTEMPT, "case len(a.inbox) > 0:", "case false:", [ZERO + "result-half-cancel"]),
    ("cancel-beats-deadline", ATTEMPT, "case a.cancelled:", "case a.cancelled && !a.expired():",
     [ZERO + "result-late-cancel", "TestInterruptions/late-cancel",
      "TestDecidedBeforeTheActivity/expired-cancel"]),
    ("crashed-cleanup", ATTEMPT, "case a.broken, a.cancelled && crashed:", "case a.broken:",
     ["TestOutcomes/panic-in-cleanup"]),
    ("early-deadline", ATTEMPT, "for !a.expired() {", "for false {", ["TestInterruptions/slow-clock"]),
    # Before and after a frame's first byte.
    ("recheck", ATTEMPT, "if sent == 0 {", "if frame == nil {",
     [ZERO + name for name in ("result-cancel", "result-deadline", "result-half-cancel", "result-late-cancel",
                               "log-deadline", "log-invalid")]),
    ("whole-frame", ATTEMPT, "return false // wait for room", "return sent > 0",
     tests("TestBlockedAfterTheFirstByte", "result", "log")),
    ("log-after-deadline", ATTEMPT, "case !a.cancelled && a.expired():", "case false:",
     [ZERO + "log-deadline", "TestInterruptions/deadline"]),
    ("cleanup-log", ATTEMPT, "case !a.cancelled && a.expired():", "case a.expired():",
     ["TestInterruptions/late-cancel"]),
    ("log-after-broken", ATTEMPT, "case a.broken:", "case false:", [ZERO + "log-invalid"]),
    ("dropped-sequence", ATTEMPT, "if sent > 0 {", "if sent >= 0 {", [ZERO + "log-deadline", ZERO + "log-invalid"]),
    ("one-terminal", ATTEMPT, "if a.ended {\n\t\treturn errEnded", "if false {\n\t\treturn errEnded",
     ["TestStragglerCannotWriteAfterTheTerminal"]),
    # Logs and outcomes.
    ("log-count", ATTEMPT, "a.logs == maxLogs || ", "", ["TestLimits/log-count"]),
    ("log-total", ATTEMPT, " || a.logBytes+size > maxLogBytes", "", ["TestLimits/log-total"]),
    ("log-object", ATTEMPT, "!object || !within(tree, maxNesting)", "(!object && false) || !within(tree, maxNesting)",
     ["TestLimits/log-shape"]),
    ("log-levels", ATTEMPT, "!object || !within(tree, maxNesting)", "!object", ["TestLimits/log-shape"]),
    ("log-level", ATTEMPT, '\t\treturn fmt.Errorf("log level %q is unknown", level)\n', "",
     ["TestLimits/log-shape"]),
    ("log-text", ATTEMPT, *off("!utf8.ValidString(message)"), ["TestLimits/log-shape"]),
    ("result-levels", ATTEMPT, 'case kind == "completed" && !within(tree, maxNesting):', "case false:",
     ["TestOutcomes/levels"]),
    ("failure-shape", ATTEMPT, 'case kind == "failed" && !validError(tree):', "case false:",
     tests("TestOutcomes", "bad-code", "long-name", "deep-details")),
    ("error-code", ATTEMPT, "&& validID(code) &&", "&& (validID(code) || true) &&", ["TestOutcomes/bad-code"]),
    ("error-name", ATTEMPT, "len(name) >= 1 && len(name) <= 512 &&", "(len(name) >= 1 && len(name) <= 512 || true) &&",
     ["TestOutcomes/long-name", "TestDecidedBeforeTheActivity/reason-name"]),
    ("error-message", ATTEMPT, "&& message && object", "&& (message || true) && object",
     ["TestDecidedBeforeTheActivity/reason-message"]),
    ("error-levels", ATTEMPT, "within(details, maxNesting)", "(within(details, maxNesting) || true)",
     ["TestOutcomes/deep-details", "TestDecidedBeforeTheActivity/reason-levels"]),
    # The example's compiler.
    ("compiler-arguments", COMPILER, "len(args) != 1", "len(args) < 1", ["TestCompile/extra-argument"]),
    ("compiler-input", COMPILER, *off("len(data) > maxBytes"), ["TestCompile/input-over"]),
    ("compiler-object", COMPILER, "if changes == nil {", "if false {", ["TestCompile/null"]),
    ("compiler-output", COMPILER, *off("len(output) > maxBytes"), ["TestCompile/local-bytes"]),
]


def verdicts(source, wanted):
    """Build the tests in source once, and return PASS or FAIL for each wanted one that finished."""
    found = {}
    for package in (".", "example/compiler"):
        names = [name for name in wanted if name.startswith("TestCompile") == (package != ".")]
        if not names:
            continue
        directory = source / package
        program = directory / "tests"
        subprocess.run(["go", "test", "-c", "-vet=off", "-o", program, "."], cwd=directory, check=True)
        for name in names:
            pattern = "/".join(f"^{part}$" for part in name.split("/"))
            output = subprocess.run(
                [program, "-test.v", "-test.timeout=60s", f"-test.run={pattern}"],
                cwd=directory, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            ).stdout.decode(errors="replace")
            if "the runner was too slow" in output:
                continue  # that failure says nothing about the guard
            for verdict in re.findall(rf"^ *--- (PASS|FAIL): {re.escape(name)} ", output, re.M):
                found[name] = verdict
    return found


def copy(name):
    target = ROOT / name
    shutil.copytree(SDK, target)
    return target


def control(name, file, old, new, wanted):
    source = copy(name)
    text = (source / file).read_text()
    if text.count(old) != 1:
        return name, f"its text occurs {text.count(old)} times"
    (source / file).write_text(text.replace(old, new))
    try:
        found = verdicts(source, wanted)
    except subprocess.CalledProcessError:
        return name, "doesn't compile"
    finally:
        shutil.rmtree(source)
    missed = [test for test in wanted if found.get(test) != "FAIL"]
    return name, f"{', '.join(missed)} didn't fail" if missed else ""


def main():
    if len({name for name, *_ in CONTROLS}) != len(CONTROLS):
        raise SystemExit("two controls have one name")
    ROOT.mkdir(parents=True)
    wanted = sorted({test for *_, names in CONTROLS for test in names})
    found = verdicts(copy("unchanged"), wanted)
    failed = [test for test in wanted if found.get(test) != "PASS"]
    if failed:
        raise SystemExit(f"failed without a change: {', '.join(failed)}")
    bad = 0
    with ThreadPoolExecutor(os.cpu_count()) as pool:
        for name, problem in pool.map(lambda row: control(*row), CONTROLS):
            print(f"not ok {name}: {problem}" if problem else f"ok {name}", flush=True)
            bad += bool(problem)
    if bad:
        raise SystemExit(f"{bad} controls proved nothing")
    print(f"ok {len(CONTROLS)} controls")


main()
