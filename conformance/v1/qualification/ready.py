"""Private root-01 inputs for one complete, independently judged engine run."""

from contextlib import ExitStack, contextmanager
from copy import copy
import os
import re
import shutil
import stat

from contract import MIB, canonical, decoded, require, sha
from foreign import prepare
from foreign.files import absolute, create as mkdir, stamp
from publication import BLOOD, RUST, Publication
from trial import auth, build, create, fresh


_ROOTS = {"legacy-cargo", "legacy-node", "other-schema", "partial-marker"}


def _stage(args):
    verifier, probe = getattr(args, "verifier", None), getattr(args, "probe", None)
    require(args.release == (verifier is None) and (not args.release or probe is None), "ready-tools")
    require(not getattr(args, "long_delay", False)
            and getattr(args, "handler_variant", "ordinary") == "ordinary", "ready-variant")
    for path in (args.program, args.handler, args.reader, args.runtime_lock, args.loader_lock,
                 verifier, probe):
        if path is not None:
            absolute(path)
    # build() populates its argument. Keep any prior measurements independent.
    stage = build(copy(args))
    require(stage.locks == getattr(args, "locks", stage.locks)
            and stage.descriptor_hash == getattr(args, "descriptor_hash", stage.descriptor_hash),
            "ready-measurements")
    return stage


def _contender(args):
    fields = dict(engine=args.engine, schema=args.schema, program=str(args.program),
                  reader=str(args.reader), runtimeLock=str(args.runtime_lock),
                  loaderLock=str(args.loader_lock))
    if not args.release:
        fields["verifier"] = str(args.verifier)
    return fields


def _admit(t):
    require(t.ids.name == "check" and t.ids.delay == 2000, "ready-subject")
    store = Publication(t)
    t.check()
    t.write("A")
    reply = t.call("start")
    # Pin contents and inodes before the first post-start reader. The driver's
    # admitted() checks the creation receipt and the entire one-event snapshot.
    store.measure(ready=True)
    t.admitted(reply)
    store.measure(ready=True, snapshot=t.inspect())
    store.unlocked()
    require(t.authority == auth(1, "IDLE") and t.history.current["status"] == "READY"
            and not (t.observer.commands or t.observer.live or t.observer.io_stops), "offline-ready")
    t.verify_stage()
    return store.admitted


def _summary(evidence):
    def inventory(members):
        require(members, "empty-root")
        return dict(members=len(members), sha256=sha(canonical(members)))

    fixtures = evidence["fixtures"]
    require(fixtures.keys() == _ROOTS, "ready-fixtures")
    return dict(ready=inventory(evidence["ready"]),
                fixtures={name: inventory(fixtures[name]) for name in sorted(_ROOTS)})


@contextmanager
def inputs(directory, selected, opposite, node, cargo):
    """Yield (private --root-inputs path, inventory summary) to a serial producer."""
    directory, node, cargo = map(absolute, (directory, node, cargo))
    require({(selected.engine, selected.schema), (opposite.engine, opposite.schema)}
            == {("rust", RUST), ("blood", BLOOD)}, "ready-engines")
    require(type(selected.release) is bool and selected.release is opposite.release, "ready-mode")
    require(selected.handler == opposite.handler and selected.go == opposite.go
            and re.fullmatch(r"go[0-9.]+", selected.go), "ready-handler")
    subject, other = _stage(selected), _stage(opposite)
    handler = subject.locks["handler"]
    require(handler == other.locks["handler"] and len({
        handler["sha256"], subject.locks["engine"]["sha256"], other.locks["engine"]["sha256"]
    }) == 3, "ready-payloads")

    primary = None
    try:
        with ExitStack() as stack:
            stack.callback(os.umask, os.umask(0o077))
            mkdir(directory)
            stack.callback(shutil.rmtree, directory)
            t = stack.enter_context(fresh(subject, "root-01", "ready-inputs"))
            members = _admit(t)
            ids = t.ids
            batch = stack.enter_context(prepare(
                directory / "fixtures", ready=t.root, members=members, path=t.path,
                engine=subject.engine, schema=subject.schema, app=ids.app,
                revision=ids.revision, run=ids.run, plan=ids.plan, node=node, cargo=cargo))
            path = directory / "root-inputs.json"
            expected = canonical(dict(fixtures=batch.fixtures, contender=_contender(other)))
            create(path, expected)
            pinned = stamp(path.lstat())

            def verify():
                info = path.lstat()
                require(info.st_mode == stat.S_IFREG | 0o600 and info.st_uid == os.geteuid()
                        and info.st_nlink == 1 and 0 < info.st_size <= MIB, "root-inputs-file")
                raw = path.read_bytes()
                document = decoded(raw)
                evidence = batch.verify(document["fixtures"])
                require(raw == expected and document["contender"] == _contender(opposite)
                        and stamp(info) == pinned == stamp(path.lstat()), "root-inputs-changed")
                return _summary(evidence)

            summary = verify()
            try:
                yield path, summary
            except BaseException as failure:
                # Defer propagation through prepare() and fresh(): both have
                # their own exit checks, which can also fail on a damaged run.
                primary = failure
            finally:
                require(verify() == summary, "ready-summary")
    except BaseException:
        if primary is None:
            raise
        primary.add_note("READY verification or cleanup also failed")
    if primary is not None:
        raise primary
