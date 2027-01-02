"""Private-store separation and Linux first-use contention (gate supplies both builds)."""
from copy import copy, deepcopy
import fcntl
import os
from pathlib import Path
import shutil
import tempfile

from boundaries import healthy_layout, publication_audit, replace, root_exclusive
from contract import IDs, SCHEDULES, TRIALS, WATCHDOG, actions, canonical, decoded, require, same, sha
from processes import EntryAudit, compose
from publication import Publication, supported
from trial import build, contents, fresh, layout


def refused(t, root):
    before = contents(root)
    prior = len(t.observer.mappers)
    for op in ("inspect", "start"):
        cmd = t.command(op, path=t.other, overrides={"WHARFIE_DATA_ROOT": str(root)})
        t.finish(cmd, expected=5, error="WRONG_STORE")
        require(before == contents(root) and len(t.observer.mappers) == prior, "foreign-mutation")
        t.history.physical(t.observer, [])
        t.mark("wrong-store", operation=op)


def contention(info, holder, waiter):
    """One kernel observation: the specified waiter blocked on this holder."""
    device = f"{os.major(info.st_dev):02x}:{os.minor(info.st_dev):02x}:{info.st_ino}"
    lock = None
    for row in Path("/proc/locks").read_text().splitlines():
        words = row.split()
        if words[1:6] == ["FLOCK", "ADVISORY", "WRITE", str(holder), device]:
            lock = words[0]
        if words[0] == lock and words[1:7] == [
                "->", "FLOCK", "ADVISORY", "WRITE", str(waiter), device]:
            return True
    return False


def queue(t, other, store):
    """Handoff driver → subject → contender, without relying on flock FIFO."""
    observer = t.observer
    fd = os.open(t.root, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        info = os.fstat(fd)
        require(os.path.samestat(info, store.info), "root-lock")
        # Linux x86_64: flock and filesystem lookups (open*, stat*, getdents*).
        # Hold each *original* call, never interrupt, reissue or fake a result.
        flock = 73
        lookups = (2, 4, 6, 78, 217, 257, 262, 332, 437)
        first = second = inside = None

        def subject(pid, number, args):
            nonlocal first, inside
            if first is None and observer.mappers and number == flock and root_exclusive(info, pid, args):
                first = pid
                return False
            elif pid == first and inside is None and number in lookups:
                inside = pid
                return False

        def contender(pid, number, args):
            nonlocal second
            if second is None and root_exclusive(info, pid, args):
                second = pid
                return False

        audit = compose(EntryAudit((flock, *lookups), subject), publication_audit(store))
        winner = t.command("start", audit=audit)
        observer.racers[winner.proc.pid] = str(t.path)
        end = winner.begin + WATCHDOG
        # A read-only preflight can itself use LOCK_EX. Let that finish,
        # then take the driver lock at the subject's post-map flock entry.
        observer.wait(lambda: first in observer.parked, end, "publication-entry")
        require(not any(t.root.iterdir()), "publication-before-lock")
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        observer.unpark(first)
        observer.wait(lambda: contention(info, os.getpid(), winner.proc.pid), end, "first-waiter")
        t.note("first-waiter", holder="driver", waiter=t.build.engine)
        loser = other.command("start", audit=EntryAudit((flock,), contender))
        observer.racers[loser.proc.pid] = str(other.path)
        observer.wait(lambda: second in observer.parked, end, "second-entry")
        require(contention(info, os.getpid(), winner.proc.pid) and not any(t.root.iterdir()),
                "publication-before-lock")
        # Both exclusive calls are pending. Admit only the subject into the
        # critical section, and stop its first lookup before it can publish.
        fcntl.flock(fd, fcntl.LOCK_UN)
        observer.wait(lambda: inside in observer.parked, end, "publication-lookup")
        observer.unpark(second)
        observer.wait(lambda: contention(info, winner.proc.pid, loser.proc.pid), end, "second-waiter")
        require(not any(t.root.iterdir()) and not winner.out and not loser.out, "publication-before-race")
        t.mark("queued-both", holder=t.build.engine, waiter=other.build.engine)
        observer.unpark(inside)
        return winner, loser
    finally:
        os.close(fd)


def race(t, other):
    store = Publication(t)
    supported(other.build)
    published, membership = healthy_layout(t)
    t.write("A")
    other.path = t.path
    other.root = t.root
    other.env["WHARFIE_DATA_ROOT"] = str(t.root)
    # A single waitpid(-1) observer owns the concurrent pair.
    observer = other.observer
    other.observer = t.observer
    t.observer.handler_paths.add(str(other.stage / "handler"))
    try:
        winner, loser = queue(t, other, store)
        answer = t.finish(winner)
        other.finish(loser, expected=5, error="WRONG_STORE")
    finally:
        other.observer = observer
    require(store.published is not None and layout(store.published) == published
            and store.measure(ready=True) == membership, "publication-membership")
    t.observer.mapped_by(winner, t.path)
    t.mapper_count = len(t.observer.mappers)
    if t.mapper_count == 2:
        t.observer.mapped_by(loser, other.path)
    require(sum(m.argv[0] == str(t.stage/"handler") for m in t.observer.mappers) == 1
            and 1 <= t.mapper_count <= 2, "race-mappers")
    t.admitted(answer)
    store.measure(ready=True, snapshot=t.inspect())
    refused(other, t.root)
    store.measure(ready=True, snapshot=t.stable())
    t.mark("one-winner", contender=other.build.engine, payload=other.build.locks["engine"],
           members=len(store.admitted))


def contender(config, inputs):
    args = copy(config)
    args.engine = inputs["engine"]
    require({args.engine, config.engine} == {"blood", "rust"}, "contender-engine")
    args.schema = inputs["schema"]
    supported(args)
    args.program = Path(inputs["program"])
    args.reader = Path(inputs["reader"])
    args.runtime_lock = Path(inputs["runtimeLock"])
    args.loader_lock = Path(inputs["loaderLock"])
    paths = [args.program, args.reader, args.runtime_lock, args.loader_lock]
    if not args.release:
        args.verifier = Path(inputs["verifier"])
        paths.append(args.verifier)
        args.probe = None
    require(all(p.is_absolute() for p in paths), "contender-path")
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


def ambiguous(root):
    # O_EXCL reserves an absent name even when the store already has a
    # member called "unexpected" or names resembling our temporary files.
    fd, path = tempfile.mkstemp(dir=root, prefix="unexpected-")
    with os.fdopen(fd, "wb") as stream:
        stream.write(b"foreign")
        stream.flush()
        os.fsync(fd)
    return Path(path)


def root_checks(config):
    supported(config)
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
                    ambiguous(t.root)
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
