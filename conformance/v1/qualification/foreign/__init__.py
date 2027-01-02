"""Produce four fresh fixture directories for #500's private --root-inputs."""

from contextlib import contextmanager
import os
import platform

from .files import absolute, capture, create, directory, materialize, require
from .legacy import legacy
from .portable import Admission, variants


_PINNED = object()


class Batch:
    def __init__(self, ready, original, admission, out, roots):
        self._ready = ready
        self._original = original
        self._admission = admission
        self._out = out
        self._roots = roots
        self._active = True

    def _paths(self):
        return {name: str(self._out / name) for name in self._roots}

    def verify(self, fixtures=_PINNED):
        require(self._active, "expired fixture batch")
        require(fixtures is _PINNED or fixtures == self._paths(), "fixture mapping changed")
        require(capture(self._ready) == self._original, "READY source changed")
        with directory(self._out) as parent:
            require(set(os.listdir(parent)) == self._roots.keys(), "fixture membership changed")
        used = self._original.inodes
        for name, pinned in self._roots.items():
            current = capture(self._out / name)
            require(current == pinned, f"{name} changed")
            require(used.isdisjoint(current.inodes), "overlapping fixtures")
            used.update(current.inodes)
        return dict(store=self._admission.store, runId=self._admission.run,
                    planId=self._admission.plan, otherSchema=self._admission.wrong,
                    ready=self._original.evidence(),
                    fixtures={name: tree.evidence() for name, tree in self._roots.items()})

    @property
    def fixtures(self):
        self.verify()
        return self._paths()


@contextmanager
def prepare(out, *, ready, members, engine, schema, app, revision, run, plan, path, node, cargo):
    """Use only inside a disposable gate workspace. The caller owns cleanup."""
    require(platform.system() == "Linux" and platform.machine() == "x86_64"
            and os.confstr("CS_GNU_LIBC_VERSION").startswith("glibc "), "Linux glibc x64 required")
    ready, out = absolute(ready), absolute(out)
    require(out != ready and ready not in out.parents and out not in ready.parents,
            "overlapping input and output")
    node, cargo = absolute(node), absolute(cargo)
    admission = Admission(engine, schema, app, revision, run, plan, str(absolute(path)))
    original = capture(ready)
    require(original.members == members, "READY measurements differ")
    copies = variants(original.files, admission)
    create(out, excluded=original.inodes)
    roots = {name: materialize(out / name, files) for name, files in copies.items()}
    roots.update(legacy(out, node, cargo))
    batch = Batch(ready, original, admission, out, roots)
    batch.verify()
    try:
        yield batch
    finally:
        try:
            batch.verify()
        finally:
            batch._active = False
