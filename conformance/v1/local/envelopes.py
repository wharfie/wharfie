"""Substitute exact bytes before parsing. Exercise the same framed role checks."""

from hashlib import sha256

from bounds import render, signal
from codec import authored, canonical, decode, exact, rejects, require
from identities import LOCAL, sample_descriptor
from values import descriptor, local_spellings, m1_spellings, pinned, triplet
from wire import frame, mapper, only, request_body, result_value, stdout


def nested(n):
    return b"[" * n + b"0" + b"]" * n


def trailing_document(doc, suffix, read_contract):
    # A stale pin masks the decoder. Use the complete original descriptor
    # first, then pin both top-level values together without a separator.
    prefix = canonical(doc)
    original = sha256(prefix).hexdigest()
    require(exact(pinned(prefix, original, read_contract), doc["contract"]), "valid-prefix")
    both = prefix + suffix
    rejects("INTEGRITY", pinned, both, original, read_contract)
    rejects("syntax", pinned, both, sha256(both).hexdigest(), read_contract)
    return both


def check_codec(probe, accepted, errors):
    private = probe["canonical"]
    require(private["build"] == "instrumented" and private["command"] == "canonical"
            and private["length"] == "uint32be" and private["maxBodyBytes"] == 1048576
            and private["answers"] == "vectors/canonical.raw" and private["reject"] == "vectors/reject/"
            and exact(private["accept"], dict(exit=0, stdout="framed-canonical-utf8", stderr=""))
            and exact(private["refuse"], dict(exit=2, stdout="", stderr="")), "canonical-probe")
    positive, trailing = probe["order-equivalent"], probe["trailing"]
    require(positive["raw"] == "vectors/order-equivalent.raw"
            and positive["expectEach"] == dict(exit=3, stdout="", stderr="NOT_FOUND\n")
            and trailing["raw"] == "vectors/reject/trailing.raw"
            and trailing["expectEach"] == dict(exit=2, stdout="", stderr="DESCRIPTOR\n")
            and trailing["extraDocument"] == dict(source="canonical-staged-descriptor", suffixHex="5b5d",
                                                  pin="sha256-of-concatenation"), "public-codec")
    suffix = bytes.fromhex(trailing["extraDocument"]["suffixHex"])
    stage = sample_descriptor("rust", "test", "ordinary", 2000)
    require(stage["contract"]["workflows"]["check"]["steps"][0]["input"] == {"kind": "workflow-input"},
            "original-selector")
    both = trailing_document(stage, suffix, lambda raw: decode(raw)["contract"])
    trailing_document(decode((LOCAL / "descriptor.raw").read_bytes()), suffix, descriptor)

    # Compare the complete private reply, not parsed equality. In particular,
    # echoing a spelling or framing its LF is wrong even on successful decode.
    def reply(answer, status, out, err):
        expected = (2, b"", b"") if answer is None else (0, frame(answer), b"")
        require(exact((status, out, err), expected), "canonical-reply")

    for raw, answer in accepted:
        encoded = canonical(only(frame(raw)))
        reply(answer, 0, frame(encoded), b"")
        rejects("canonical-reply", reply, answer, False, frame(encoded), b"")
        for wrong in (b"", bytearray(frame(encoded)), frame(raw), frame(encoded + b"\n"), frame(encoded) * 2):
            rejects("canonical-reply", reply, answer, 0, wrong, b"")
    for reason, raw in [*errors, ("syntax", both)]:
        rejects(reason, only, frame(raw))
    reply(None, 2, b"", b"")
    rejects("canonical-reply", reply, None, 2, b"", b"DESCRIPTOR\n")
    rejects("canonical-reply", reply, None, 2, frame(b"null"), b"")


def check_envelopes(ids, codec):
    accepted, errors = m1_spellings(codec)
    check_codec(codec, accepted, errors)
    extra, rejected = local_spellings()
    accepted.extend(extra)
    errors.extend(rejected)
    mark = "@probe"

    def probe(skeleton, read, parent_depth=0):
        # Subtract one when the payload is an object containing the token.
        left, right = canonical(skeleton).split(b'"@probe"')

        def check(raw):
            return read(left + raw + right)

        for token, expected in accepted:
            require(canonical(check(token)) == expected, "canonical-value")
        for reason, token in errors:
            rejects(reason, check, token)
        triplet(64, "authored-depth", lambda n: check(nested(n - parent_depth)))

    probe(mark, signal)
    doc = decode((LOCAL / "descriptor.raw").read_bytes())
    doc["contract"]["workflows"]["publish"]["steps"][2]["input"] = dict(kind="literal", value=mark)
    probe(doc, lambda raw: descriptor(raw)["workflows"]["publish"]["steps"][2]["input"]["value"])
    probe(dict(processVersion=2, input=mark, caller=dict(metadata={})),
          lambda raw: mapper(frame(raw))["input"])
    probe(dict(processVersion=2, input=1, caller=dict(metadata=dict(m=mark))),
          lambda raw: mapper(frame(raw))["caller"]["metadata"]["m"], 1)

    packets = dict(line.split(b" ", 1) for line in (LOCAL / "cancel.raw").read_bytes().splitlines())
    attempt = ids["write-attempt"]
    start = decode(packets[b"start"])

    def read_start(raw):
        body = only(frame(raw))
        request_body(dict(input=body["input"], caller=body["caller"]))
        return body

    probe(dict(start, input=mark), lambda raw: read_start(raw)["input"])
    probe(dict(start, caller=dict(metadata=dict(m=mark))),
          lambda raw: read_start(raw)["caller"]["metadata"]["m"], 1)

    def read_log(raw):
        logs = []
        stdout(frame(raw) + frame(packets[b"failed"]), attempt, logs_out=logs)
        return logs[0]["fields"]["m"]

    probe(dict(decode(packets[b"log"]), fields=dict(m=mark)), read_log, 1)
    failed = dict(decode(packets[b"failed"]), sequence=1)
    failed["error"]["details"] = dict(m=mark)
    probe(failed, lambda raw: stdout(frame(raw), attempt)["error"]["details"]["m"], 1)
    completed = dict(protocol="wharfie.activity", protocolVersion=1, type="completed",
                     sequence=1, attemptId=attempt, result=mark)
    probe(completed, lambda raw: stdout(frame(raw), attempt)["result"])
    probe(dict(kind="workflowOutput", schemaVersion=1, value=mark),
          lambda raw: result_value(decode(raw)["value"]))

    def disclosure(raw):
        output = decode(raw)
        value = authored(output["outputs"][1]["value"])
        require(exact(decode(render(output))["outputs"][1]["value"], value), "inert")
        return value

    documents = dict(line.split(b" ", 1) for line in (LOCAL / "receipts.raw").read_bytes().splitlines())
    output = decode(documents[b"output"])
    output["outputs"][1]["value"] = mark
    probe(output, disclosure)

    # M1 isolated decoder, then a complete terminal with one enclosing
    # object: document depth wins at 129; authored depth masks 127 and 128.
    triplet(128, "document-depth", lambda n: only(frame(nested(n))))
    for n in (127, 128, 129):
        packet = frame(canonical(completed).replace(b'"@probe"', nested(n - 1)))
        if n <= 128:
            only(packet)
            rejects("authored-depth", stdout, packet, attempt)
        else:
            rejects("document-depth", only, packet)
            rejects("document-depth", stdout, packet, attempt)
