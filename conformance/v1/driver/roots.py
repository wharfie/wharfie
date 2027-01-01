"""Private-store separation and Linux first-use contention (gate supplies both builds)."""
from copy import copy, deepcopy
import fcntl
import os
from pathlib import Path
import shutil

from boundaries import replace
from contract import IDs, SCHEDULES, TRIALS, actions, canonical, decoded, require, same, sha
from processes import until
from trial import build, contents, create, fresh, layout


def refused(t, root):
    before = contents(root)
    prior = len(t.observer.mappers)
    for op in ("inspect", "start"):
        cmd = t.command(op, path=t.other, overrides={"WHARFIE_DATA_ROOT": str(root)})
        t.finish(cmd, expected=5, error="WRONG_STORE")
        require(before == contents(root) and len(t.observer.mappers) == prior, "foreign-mutation")
        t.history.physical(t.observer, [])
        t.mark("wrong-store", operation=op)


def race(t, other):
    """Queue both real submitters on the same external directory flock.

    The kernel waiter order, not a sleep or an engine fault hook, selects
    which contender enters the publication critical section first.
    """
    # Learn the private layout from an uncontended admission of this same
    # build, not from either contender's account of what it published.
    with fresh(t.build, t.case, t.trial) as alone:
        alone.admit()
        alone.inspect()
        membership = layout(contents(alone.root))
        require(membership, "empty-publication")
    t.write("A")
    other.path = t.path
    other.root = t.root
    other.env["WHARFIE_DATA_ROOT"] = str(t.root)
    # A single waitpid(-1) observer owns the concurrent pair.
    observer = other.observer
    other.observer = t.observer
    t.observer.handler_paths.add(str(other.stage / "handler"))
    fd = os.open(t.root, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        info = os.fstat(fd)
        device = f"{os.major(info.st_dev):02x}:{os.minor(info.st_dev):02x}:{info.st_ino}"

        def queued(proc):
            for row in Path("/proc/locks").read_text().splitlines():
                words = row.split()
                if words[1:7] == ["->", "FLOCK", "ADVISORY", "WRITE", str(proc.proc.pid), device]:
                    return True
            return False

        winner = t.command("start")
        t.observer.racers[winner.proc.pid] = str(t.path)
        t.observer.wait(lambda: queued(winner), until(), "first-waiter")
        loser = other.command("start")
        t.observer.racers[loser.proc.pid] = str(other.path)
        t.observer.wait(lambda: queued(loser), until(), "second-waiter")
        require(queued(winner) and not any(t.root.iterdir()), "publication-before-lock")
        t.mark("queued-both")
    finally:
        os.close(fd)
        other.observer = observer
    answer = t.finish(winner)
    other.finish(loser, expected=5, error="WRONG_STORE")
    t.observer.mapped_by(winner, t.path)
    t.mapper_count = len(t.observer.mappers)
    if t.mapper_count == 2:
        t.observer.mapped_by(loser, other.path)
    require(sum(m.argv[0] == str(t.stage/"handler") for m in t.observer.mappers) == 1
            and 1 <= t.mapper_count <= 2, "race-mappers")
    t.admitted(answer)
    t.inspect()
    final = contents(t.root)
    require(membership == layout(final), "publication-membership")
    refused(other, t.root)
    t.stable()
    t.mark("one-winner", contender=other.build.engine, payload=other.build.locks["engine"],
           members=len(final))


def contender(config, inputs):
    args = copy(config)
    args.engine = inputs["engine"]
    require({args.engine, config.engine} == {"blood", "rust"}, "contender-engine")
    args.schema = inputs["schema"]
    args.program = Path(inputs["program"])
    args.reader = Path(inputs["reader"])
    args.runtime_lock = Path(inputs["runtimeLock"])
    args.loader_lock = Path(inputs["loaderLock"])
    if not args.release:
        args.verifier = Path(inputs["verifier"])
        args.probe = None
    require(all(p.is_absolute() for p in [args.program, args.reader, args.runtime_lock,
                                          args.loader_lock]), "contender-path")
    return build(args)


def other_revision(t):
    recipe = SCHEDULES["probes"]["root-01"]["other-revision"]
    t.admit()
    before = t.stable()
    files = contents(t.root), contents(t.witness)
    changed = deepcopy(t.build.descriptor)
    changed["contract"]["workflows"]["check"]["steps"][1]["delayMs"] = recipe["delayMs"]
    ids = IDs(changed, t.ids.name)
    require(ids.revision != t.ids.revision and ids.plan != t.ids.plan
            and ids.run == t.ids.run, "changed-revision")
    raw = canonical(changed)
    pin = sha(raw)
    t.binding["changed"] = dict(descriptorSha256=pin, revision=ids.revision)
    t.mark("pin-delay")
    for op in ("inspect", "start"):
        replace(t.descriptor, raw)
        try:
            cmd = t.command(op, path=t.other, overrides={"WHARFIE_PORTABLE_DESCRIPTOR_SHA256": pin})
            t.finish(cmd, expected=5, error="WRONG_STORE")
        finally:
            replace(t.descriptor, canonical(t.build.descriptor))
        require((contents(t.root), contents(t.witness)) == files and not t.observer.cli,
                "revision-mutation")
        same(t.stable(), before, "revision-snapshot")
        t.mark("inspect" if op == "inspect" else "start-Q", exit=5)
    t.mark("check-unchanged")
    same(t.actions, actions(recipe["actions"]), "revision-order")


def root_checks(config):
    inputs = decoded(config.root_inputs.read_bytes()) if config.root_inputs else {}
    for name in TRIALS["cases"]["root-01"]["both"]:
        with fresh(config, "root-01", name) as t:
            if name == "missing":
                t.call("inspect", expected=3, error="NOT_FOUND")
                t.check()
                require(not any(t.root.iterdir()), "missing-store")
                t.mark("not-found")
            elif name == "other-revision":
                other_revision(t)
            elif name in ("other-app", "ambiguous"):
                t.admit()
                if name == "ambiguous":
                    create(t.root/"unexpected", b"foreign")
                else:
                    descriptor = deepcopy(config.descriptor)
                    descriptor["contract"]["appId"] = "other-app"
                    raw = canonical(descriptor)
                    replace(t.descriptor, raw)
                    t.env["WHARFIE_PORTABLE_DESCRIPTOR_SHA256"] = sha(raw)
                try:
                    refused(t, t.root)
                finally:
                    replace(t.descriptor, canonical(config.descriptor))
                    t.env["WHARFIE_PORTABLE_DESCRIPTOR_SHA256"] = config.descriptor_hash
            elif name in ("first-use-race", "other-engine"):
                if "contender" not in inputs:
                    continue
                opponent = contender(config, inputs["contender"])
                with fresh(opponent, "root-01", name) as other:
                    if name == "first-use-race":
                        race(t, other)
                    else:
                        other.admit()
                        refused(t, other.root)
                        other.inspect()
            else:
                fixture = inputs.get("fixtures", {}).get(name)
                if fixture is None:
                    continue
                source = Path(fixture)
                require(source.is_absolute() and contents(source), "foreign-fixture")
                shutil.copytree(source, t.root, dirs_exist_ok=True)
                refused(t, t.root)
            yield t.trace()
