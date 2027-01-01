"""Check a fixed response-loss history, including the immutable/current split."""

from base64 import urlsafe_b64encode

from codec import canonical, decode, exact, rejects, require
from identities import LOCAL
from values import triplet


def match(actual, expected):
    # Comparing exact typed JSON also rejects bool/int aliases and private extras.
    require(canonical(actual) == canonical(expected), "receipt-shape")


def check_consent(manifest, probe, trials):
    flag = "--confirm-sensitive-output"
    variants = {"omit": [], "double": [flag, flag], "value": [flag + "=true"],
                "abbreviate": ["--confirm-sensitive"], "after-separator": ["--", flag]}
    command = manifest["commands"]["output"]
    require(command == ["wharfie", "output", "--name", "N", flag, "--json"]
            and manifest["consent"] == dict(command="output", replace=flag, variants=variants)
            and probe["states"] == ["missing", "present"] and probe["argv"].keys() == variants.keys(),
            "consent-inputs")
    refusals = [state + "-" + name for state in probe["states"] for name in variants]
    require(trials["both"] == refusals + ["confirmed-missing", "confirmed-cleanup", "redaction"]
            and trials["instrumented"] == [action + "-" + target
                for target in ("output", "protocol", "exit") for action in ("missing", "changed")],
            "consent-cells")

    # Keep observable resolution separate from the streams: even the
    # correct diagnostic after consulting the store is too late.
    def verify(trial, args, observed):
        state, variant = trial.split("-", 1)
        require(state in probe["states"] and args == command[:4] + variants[variant] + command[5:]
                and args != command, "consent-argv")
        require(canonical(observed) == canonical(
            dict(exit=2, stdout="", stderr="CONSENT\n", resolverCalls=0)), "consent-first")

    refusal = probe["expect"]
    for trial in refusals:
        state, variant = trial.split("-", 1)
        argv = probe["argv"][variant]
        verify(trial, argv, refusal)
        rejects("consent-argv", verify, trial, command, refusal)
        lookup = (dict(exit=3, stderr="NOT_FOUND\n") if state == "missing"
                  else dict(exit=0, stderr="", stdout="{}\n"))
        for patch in (dict(resolverCalls=1), dict(stderr="USAGE\n"), dict(stdout="{}"), lookup):
            rejects("consent-first", verify, trial, argv, dict(refusal, **patch))

    # A corruption probe masked by the consent check is not an integrity
    # refusal. Only compare its public outcome here; #491 owns the copies.
    def confirmed(trial, args, response):
        require(args == command, "consent-argv")
        status, error = (3, "NOT_FOUND") if trial == "confirmed-missing" else (6, "INTEGRITY")
        require(exact(response, dict(exit=status, stdout="", stderr=error + "\n")), "confirmed-refusal")

    missing = dict(exit=3, stdout="", stderr="NOT_FOUND\n")
    damaged = dict(exit=6, stdout="", stderr="INTEGRITY\n")
    confirmed("confirmed-missing", command, missing)
    rejects("confirmed-refusal", confirmed, "confirmed-missing", command, damaged)
    for trial in trials["instrumented"]:
        confirmed(trial, command, damaged)
        for argv in probe["argv"].values():
            rejects("consent-argv", confirmed, trial, argv, damaged)
        for wrong in (missing, dict(damaged, stdout="{"), dict(exit=2, stdout="", stderr="CONSENT\n")):
            rejects("confirmed-refusal", confirmed, trial, command, wrong)


def check_log_cursors(ids):
    # Four synthetic canonical bodies. Compare the complete readback with
    # the independent fixture at each cut; #494 must verify the real chain.
    scope = dict(appId="paper", revisionId=ids["revision"], runId=ids["run"], activityId="save",
                 invocationId=ids["write-invocation"], attemptId=ids["write-attempt"], generation=1, epoch=2)
    retained = tuple(canonical(dict(protocol="wharfie.activity", protocolVersion=1, type="log",
                                    attemptId=scope["attemptId"], sequence=i, level="info", message=f"log-{i}",
                                    fields=dict(n=i))) for i in range(1, 5))
    before = retained[:3]

    def token(fields):
        return urlsafe_b64encode(canonical(fields)).rstrip(b"=").decode("ascii")

    def page(head, bodies, limit, cursor=None):
        require(type(head) is int and 0 <= head <= len(retained) and exact(bodies, retained[:head]), "log-chain")
        require(type(limit) is int and 1 <= limit <= 100, "page-size")
        sequences = [decode(body)["sequence"] for body in bodies]

        def snapshot(n):
            return dict(count=n, bytes=sum(map(len, bodies[:n])), lastSequence=sequences[n - 1] if n else 0)

        def boundary(n, i):
            return token(dict(schemaVersion=2, scope=scope, snapshot=snapshot(n),
                              nextIndex=i, previousSequence=sequences[i - 1]))

        end, start = head, 0
        if cursor is not None:
            # Enumerate this tiny fixture's valid canonical tokens directly
            # from verified prefixes. There is no record of issued cursors.
            valid = {boundary(n, i): (n, i) for n in range(2, head + 1) for i in range(1, n)}
            require(type(cursor) is str and len(cursor) <= 4096 and cursor in valid, "log-cursor")
            end, start = valid[cursor]
        stop = min(end, start + limit)
        return snapshot(end), sequences[start:stop], boundary(end, stop) if stop < end else None

    require(exact(page(0, (), 1), (dict(count=0, bytes=0, lastSequence=0), [], None)), "log-page")
    rejects("page-size", page, 3, before, True)
    frozen = dict(count=3, bytes=sum(map(len, before)), lastSequence=3)
    two = dict(schemaVersion=2, scope=scope, snapshot=frozen, nextIndex=2, previousSequence=2)
    one = dict(two, nextIndex=1, previousSequence=1)
    first = page(3, before, 2)
    shorter = page(3, before, 1)
    require(exact(first, (frozen, [1, 2], token(two))) and exact(shorter, (frozen, [1], token(one))), "log-page")
    # Both coordinates changed together give the *same bytes* as limit 1.
    require(token(one) == shorter[2] != first[2]
            and exact(page(4, retained, 2, token(one)), (frozen, [2, 3], None))
            and exact(page(4, retained, 1, shorter[2]), (frozen, [2], first[2]))
            and exact(page(4, retained, 2, first[2]), (frozen, [3], None)), "log-page")
    fresh = dict(count=4, bytes=sum(map(len, retained)), lastSequence=4)
    require(exact(page(4, retained, 4), (fresh, [1, 2, 3, 4], None)), "log-page")
    rejects("log-cursor", page, 3, before, 2, token(dict(two, snapshot=fresh)))
    for invalid in (dict(two, nextIndex=1), dict(two, previousSequence=1),
                    dict(two, nextIndex=0, previousSequence=0), dict(two, nextIndex=3, previousSequence=3),
                    dict(one, nextIndex=True), dict(one, previousSequence=True),
                    dict(two, scope=dict(scope, generation=True)), dict(two, scope=dict(scope, epoch=3)),
                    dict(two, scope=dict(scope, attemptId=ids["direct-attempt-1"])),
                    dict(two, snapshot=dict(frozen, count=4)), dict(two, snapshot=dict(frozen, lastSequence=4)),
                    dict(two, snapshot=dict(frozen, bytes=frozen["bytes"] + 1)), dict(two, limit=2)):
        rejects("log-cursor", page, 4, retained, 2, token(invalid))
    for invalid in (first[2] + "=", first[2][1:], "a" * 4097):
        rejects("log-cursor", page, 4, retained, 2, invalid)
    damaged = before + (retained[3].replace(b"log-4", b"log-X"),)
    rejects("log-chain", page, 4, damaged, 2, first[2])
    require(exact(page(4, retained, 2, first[2]), (frozen, [3], None)), "log-page")
    print("PASS: frozen log pages after append, equal limit-1 cursor bytes, invalid boundaries and corrupt tail")


def check_receipts(ids):
    scope = dict(appId="paper", revisionId=ids["revision"], runId=ids["run"])
    waiting = dict(stepId="wait", stepIndex=0, status="WAITING", runStatus="RUNNING",
                   invocationStatus=None, disposition="TIMER_WAITING")
    blocked = dict(stepId="write", stepIndex=2, status="UNCERTAIN", runStatus="BLOCKED",
                   invocationStatus="UNCERTAIN", disposition="ACTIVITY_UNCERTAIN")
    creation = dict(schemaVersion=2, kind="wharfie.portable.start", scope=scope,
                    name="print", workflowId="publish")
    expected = {
        "admit": dict(creation, current=waiting, replayed=False),
        "replay": dict(creation, current=blocked, replayed=True),
        "delivery": dict(schemaVersion=2, kind="wharfie.portable.signal", scope=scope,
                         name="print", signalId="go", deliveryId="early", outcome="REJECTED",
                         reason="early-signal", replayed=True, current=blocked),
        "output": dict(schemaVersion=2, kind="wharfie.portable.output", scope=scope,
                       authority="none", authoritative=False, integrity=dict(verified=True),
                       disclosure="application-sensitive-unredacted",
                       snapshot=dict(runKind="workflow", status="BLOCKED", lastSequence=7),
                       outputs=[dict(stepId="wait", stepIndex=0, value=dict(
                           scheduledAt=80, dueAt=85, firedAt=85)),
                                dict(stepId="go", stepIndex=1, value=1)], terminal=None),
    }
    for line in (LOCAL / "receipts.raw").read_bytes().splitlines():
        name, raw = line.split(b" ", 1)
        target = expected.pop(name.decode())
        actual = decode(raw)
        match(actual, target)
        rejects("receipt-shape", match, dict(actual, fence="secret"), target)
        if name == b"replay":
            for patch in [dict(replayed=1), dict(replayed=False), dict(attempt=None),
                          dict(current=waiting), dict(current=dict(blocked, runStatus="UNCERTAIN")),
                          dict(scope=dict(scope, runId=ids["direct-run"]))]:
                rejects("receipt-shape", match, dict(actual, **patch), target)
        if name == b"delivery":
            rejects("receipt-shape", match, dict(actual, reason="late-signal"), target)
        if name == b"output":
            rejects("receipt-shape", match, dict(actual, outputs=actual["outputs"][:1]), target)
            rejects("receipt-shape", match, dict(actual, authoritative=True), target)
            wait, go = actual["outputs"]
            for items in ([dict(wait, stepIndex=False), go], [wait, dict(go, value=True)]):
                rejects("receipt-shape", match, dict(actual, outputs=items), target)
    require(not expected, "receipt-inventory")

    def page_size(token):
        require(token.isascii() and token.isdecimal() and 1 <= int(token) <= 100
                and not token.startswith("0"), "page-size")

    triplet(100, "page-size", lambda n: page_size(str(n)))
    for token in ("0", "01", "+1"):
        rejects("page-size", page_size, token)
    check_log_cursors(ids)
