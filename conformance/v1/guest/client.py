"""One-shot fixture judge. Expectations come from the case, never the peer."""

import hashlib
import json


class Violation(AssertionError):
    pass


def encode(value):
    return json.dumps(value, sort_keys=True, allow_nan=False, separators=(",", ":")).encode()


def distinct(pairs):
    obj = {}
    for key, value in pairs:
        if key in obj:
            raise Violation("ambiguous-reply")
        obj[key] = value
    return obj


def check(send, request, *, mode="observed", current=None, receipt=None, error=None):
    """Accept raw request bytes only to inject bad inputs. Never echo peer data."""
    if isinstance(request, bytes):
        data = request
    else:
        data = encode(request)
        if len(data) > 4096:
            raise Violation("oversize-request")
    try:
        raw = send(data)
    except OSError:
        raise Violation("lost-reply") from None
    if raw is None or raw == b"":
        raise Violation("lost-reply")
    if type(raw) is not bytes or len(raw) > 4096:
        raise Violation("unbounded-reply")
    try:
        reply = json.loads(raw.decode("utf-8"), object_pairs_hook=distinct)
        encode(reply)  # also rejects non-finite values
    except (ValueError, RecursionError):
        raise Violation("malformed-reply") from None
    if type(reply) is not dict or encode(reply.get("v")) != b"1":
        raise Violation("malformed-reply")
    digest = hashlib.sha256(data).hexdigest() if len(data) <= 4096 else None
    if "replyTo" not in reply or reply["replyTo"] != digest:
        raise Violation("unbound-reply")
    if "error" in reply and {"mode", "current", "receipt"} & reply.keys():
        raise Violation("ambiguous-reply")
    if error and "error" not in reply:
        raise Violation("missing-refusal")
    expected = ({"error": error} if error else
                {"mode": mode, "receipt": receipt, "current": current})
    if set(reply) != {"v", "replyTo"} | expected.keys():
        raise Violation("unexpected-fields")
    for key, value in expected.items():
        if encode(reply[key]) != encode(value):
            raise Violation("wrong-" + key)
