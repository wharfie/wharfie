"""Substitute exact bytes before parsing. Exercise the same framed role checks."""

from bounds import render, signal
from codec import authored, canonical, decode, rejects, require
from identities import LOCAL
from values import descriptor, spellings, triplet
from wire import frame, mapper, only, request_body, result_value, stdout


def nested(n):
    return b"[" * n + b"0" + b"]" * n


def check_envelopes(ids):
    accepted, errors = spellings()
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
        require(decode(render(output))["outputs"][1]["value"] == value, "inert")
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
