"""Measure M1 build inputs and derive the expected stages before collection."""

from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
from typing import NamedTuple

from compare import (ENGINES, Rejected, distinct_roles, fields, matches, read_input,
                     regular_file, require, unique_object)
from plan import CASE_SHA, SUITE, encode, prepare, sha
from receipts import BASE, VERIFIERS, canonical, lock, revision, steps


SCHEMAS = {"rust": "rust-portable-1", "blood": "blood.m1.3"}
BUILDS = tuple((engine, kind) for engine in ENGINES for kind in ("test", "release"))


class Subjects(NamedTuple):
    handlers: dict
    stages: list
    engine: dict
    peers: list
    pins: dict


def _digest(path):
    """Keep the hash state for the ordinary handler's one-byte extension."""
    require(isinstance(path, Path) and path.is_absolute(), "subject-path")
    with regular_file(path) as source:
        size = os.fstat(source.fileno()).st_size
        require(0 < size <= 256 << 20, "subject-size")
        digest = hashlib.sha256()
        remaining = size
        while remaining:
            chunk = source.read(min(remaining, 1 << 20))
            require(chunk, "subject-short-read")
            digest.update(chunk)
            remaining -= len(chunk)
        require(not source.read(1), "subject-long-read")
    return size, digest


def _payload(path):
    size, digest = _digest(path)
    return dict(bytes=size, sha256=digest.hexdigest())


def _pins(handlers):
    size, digest = _digest(handlers["ordinary"])
    variants = {"ordinary": dict(bytes=size, sha256=digest.hexdigest())}
    digest.update(b"\0")
    changed = lock(dict(bytes=size + 1, sha256=digest.hexdigest()))
    for name, path in handlers.items():
        if name != "ordinary":
            variants[name] = _payload(path)
    return dict(witness=_payload(SUITE / "driver/witness.go"), variants=variants, changedHandler=changed)


def _templates(partitions, pins, go):
    # prepare() has checked the complete case bundle, including this template.
    template = json.loads(read_input(SUITE / "descriptor.json", 1 << 20), object_pairs_hook=unique_object)
    template["inputs"]["dependencies"] = sha(canonical(dict(stdlib=go, cgo=False, modules=[])))
    witness = pins["witness"]
    docs = {}
    for part in partitions:
        variant = part["stagedVariant"]
        doc = deepcopy(template)
        steps(doc)[1]["delayMs"] = part["delayMs"]
        doc["inputs"]["source"] = witness["sha256"] if variant == "ordinary" else sha(
            canonical(dict(witness=witness, variant=variant)))
        doc["payloads"]["handler"] = pins["variants"][variant]
        docs[part["file"]] = doc
    return docs


class _Build(NamedTuple):
    engine: str
    kind: str
    payloads: dict
    runtime: str
    loader: str

    def identify(self, template, label):
        # Only the engine and handler enter the descriptor. Auxiliary programs
        # are measured in the identify line, outside the portable revision.
        inputs = dict(template["inputs"], runtime=self.runtime, loader=self.loader)
        pair = dict(template["payloads"], engine=self.payloads["engine"])
        doc = dict(template, engine=self.engine, inputs=inputs, payloads=pair)
        payloads = dict(self.payloads, handler=pair["handler"])
        record = dict(subject=label, seed=1, buildMode="release" if self.kind == "release" else "instrumented",
                      sourceLocks=inputs, payloads=deepcopy(payloads), descriptorSha256=sha(canonical(doc)))
        return record, revision(doc)


def _build(engine, kind, args, ordinary, go, promotion):
    require(args.engine == engine and args.schema == SCHEMAS[engine], "subject-schema")
    require(args.release is (kind == "release") and (args.verifier is None) == args.release
            and (args.probe is None) == args.release
            and getattr(args, "promotion", promotion) is promotion, "subject-mode")
    require(args.go == go and args.handler == ordinary
            and getattr(args, "handler_variant", "ordinary") == "ordinary"
            and getattr(args, "long_delay", False) is False, "subject-witness")
    images = dict(engine=_payload(args.program), reader=_payload(args.reader))
    if not args.release:
        images.update(verifier=_payload(args.verifier), probe=_payload(args.probe))
    return _Build(engine, kind, images, _payload(args.runtime_lock)["sha256"],
                  _payload(args.loader_lock)["sha256"])


def _peer_order(controls):
    yield "role-peer", "none", False
    yield "separate-peer", "none", False
    # The standalone judge visits faults in a different order from trials.json.
    # It replaces the separate peer's verifier before staging the combined peer.
    # Keep both reset legs and both writers even when the label repeats.
    faults = {c["case"]: c["variants"] for c in controls if c["variants"]}
    for case in VERIFIERS:
        for v in faults.pop(case):
            yield v["change"], v["change"], v["combined"]
    yield "combined-peer", "none", True
    for case in ("duplicate-entry", "reset-timer", "reset-dispatch", "session-drift",
                 "forged-replay", "same-wrong-answer", "leaked-fence", "swapped-history",
                 "projection-drift", "mixed-admission"):
        for v in faults.pop(case):
            yield v["change"], v["change"], v["combined"]
    require(not faults, "subject-controls")
    for name in ("wrong-cut", "short-capture"):
        yield name, name, False


def _peers(controls, docs):
    raw = read_input(SUITE / "driver/peer.py", 1 << 20)
    fault, writer = b'FAULT = "none"', b"COMBINE = False"
    require(b"\r" not in raw and raw.count(fault) == raw.count(writer) == 1
            and b"\n" + fault + b"\n" + writer + b"\n" in raw, "peer-template")
    loader = sha(raw)
    peers = []
    for label, change, combined in _peer_order(controls):
        script = raw.replace(fault, f'FAULT = "{change}"'.encode())
        script = script.replace(writer, f"COMBINE = {combined}".encode())
        image = dict(bytes=len(script), sha256=sha(script))
        if change in VERIFIERS:
            # Only this program changes. The descriptor names no verifier.
            record = deepcopy(next(p for p in peers if p["subject"] == "separate-peer"))
            record["subject"] = label
            record["payloads"]["verifier"] = image
            peers.append(record)
            continue
        # All four entry points are copies of the same patched program. The
        # loader always pins the original, including for a combined writer.
        payloads = {role: image.copy() for role in ("engine", "reader", "verifier", "probe")}
        build = _Build("blood" if combined else "rust", "test", payloads, image["sha256"], loader)
        name = "protocol-failed-2000.json" if label == "disposition-drift" else BASE
        record, _ = build.identify(docs[name], label)
        peers.append(record)
    require(len(peers) == 22, "subject-peer-count")
    return peers


def _separate(index, builds, tools, pins, docs, peers):
    images = {b.payloads["engine"]["sha256"] for b in builds.values()}
    variants = {p["sha256"] for p in pins["variants"].values()}
    require(len(images) == len(builds) and len(variants) == len(pins["variants"]), "shared-subject")
    auxiliary = [{b.payloads[role]["sha256"] for b in builds.values() if role in b.payloads}
                 for role in ("reader", "verifier", "probe")]
    toolchains = [{tools[e, kind] for kind in ("test", "release")} for e in ENGINES]
    distinct_roles(
        {CASE_SHA}, {sha(encode(index))}, {p["inventorySha256"] for p in index["partitions"]},
        images, variants, {pins["changedHandler"]["sha256"]},
        {p["payloads"][role]["sha256"] for p in peers for role in ("engine", "verifier")},
        {b.runtime for b in builds.values()}, {b.loader for b in builds.values()},
        {d["inputs"]["source"] for d in docs.values()}, {docs[BASE]["inputs"]["dependencies"]},
        *auxiliary, *toolchains)


def _identify(index, images, toolchains, pins, go):
    docs = _templates(index["partitions"], pins, go)
    peers = _peers(index["controls"], docs)
    _separate(index, images, toolchains, pins, docs, peers)
    stages = []
    engine = {key: {} for key in BUILDS}
    for part in index["partitions"]:
        name = part["file"]
        records = []
        for key, build in images.items():
            subject, rev = build.identify(docs[name], build.engine)
            engine[key][name] = subject
            records.append(dict(engine=build.engine, buildKind=build.kind, revisionId=rev,
                                artifactSha256=build.payloads["engine"]["sha256"],
                                toolchainSha256=toolchains[key]))
        stages.append(dict(file=name, stagedVariant=part["stagedVariant"],
                           delayMs=part["delayMs"], builds=records))
    digests = {k: v["sha256"] for k, v in pins["variants"].items()}
    return Subjects(digests, stages, engine, peers, pins)


def restore(index, timing, pins, payloads):
    """Recompute primary revisions and peer identities from sealed build measurements."""
    hashes = timing["sha256"]
    fields(pins, ("witness", "variants", "changedHandler"))
    fields(pins["variants"], {p["stagedVariant"] for p in index["partitions"]})
    require(pins["witness"] == _payload(SUITE / "driver/witness.go"), "source-witness")
    for name, record in pins["variants"].items():
        require(lock(record)["sha256"] == hashes["handlers/" + name], "source-handler")
    require(lock(pins["changedHandler"])["bytes"] == pins["variants"]["ordinary"]["bytes"] + 1,
            "source-substitution")
    fields(payloads, {f"{engine}-{kind}" for engine, kind in BUILDS})
    images, tools, readers = {}, {}, {}
    for engine, kind in BUILDS:
        roles = payloads[f"{engine}-{kind}"]
        expected = {"engine": kind, "reader": "reader"}
        if kind == "test":
            expected.update(verifier="verifier", probe="probe")
        fields(roles, expected)
        for role, filename in expected.items():
            require(lock(roles[role])["sha256"] == hashes[f"{engine}/{filename}"], "source-payload")
        # Both modes use the same retained <engine>/reader. A shared
        # digest cannot describe two byte lengths, even if both reports agree
        # with their own identify lines.
        require(readers.setdefault(engine, roles["reader"]) == roles["reader"], "shared-reader")
        images[engine, kind] = _Build(engine, kind, roles, hashes[f"{engine}/runtime.lock"],
                                      hashes[f"{engine}/loader.lock"])
        tools[engine, kind] = hashes[f"{engine}/toolchain.json"]
    return _identify(index, images, tools, pins, timing["go"])


def measure(index, builds, toolchains, handlers, go):
    """Return trusted batch and report inputs. Keep the checkout and builds immutable."""
    try:
        reviewed, _ = prepare(index["mode"])
        require(encode(index) == encode(reviewed), "subject-plan")
        parts = reviewed["partitions"]
        fields(builds, BUILDS)
        fields(toolchains, BUILDS)
        fields(handlers, {p["stagedVariant"] for p in parts})
        require(matches(go, r"go1\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)")
                and all(matches(t, "[0-9a-f]{64}") for t in toolchains.values()), "subject-tools")
        pins = _pins(handlers)
        promotion = reviewed["mode"] == "promotion"
        images = {key: _build(*key, builds[key], handlers["ordinary"], go, promotion) for key in BUILDS}
        return _identify(reviewed, images, toolchains, pins, go)
    except (OSError, KeyError, AttributeError, TypeError, ValueError, OverflowError, RecursionError):
        raise Rejected("subject-input") from None
