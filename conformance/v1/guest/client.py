"""One-shot fixture judge. Expectations come from the case, never the peer."""

import hashlib
import json
import os
import select
import sys
from contextlib import ExitStack, redirect_stderr, redirect_stdout


class Violation(AssertionError):
    pass


def flush_captured(stream, fd):
    try:
        stream.flush()
    except BlockingIOError:
        # A full pipe already proves noise. Discard any buffered tail before restore.
        with open(os.devnull, "wb") as discard:
            os.dup2(discard.fileno(), fd, inheritable=False)
            stream.flush()


def send_once(send, data):
    """Process-wide capture for this single-threaded disposable fixture only."""
    failure = None
    with ExitStack() as pipe:
        reader, writer = os.pipe()
        pipe.callback(os.close, reader)
        pipe.callback(os.close, writer)
        os.set_blocking(writer, False)  # Bounded; no reader runs during send.
        with ExitStack() as restore:
            # Cover both Python redirects and handlers already bound to fd 1 or 2.
            for fd, stream, redirect in ((1, sys.__stdout__, redirect_stdout),
                                         (2, sys.__stderr__, redirect_stderr)):
                stream.flush()
                saved = os.dup(fd)
                restore.callback(os.close, saved)
                restore.callback(os.dup2, saved, fd, inheritable=os.get_inheritable(fd))
                os.dup2(writer, fd, inheritable=False)
                restore.callback(flush_captured, stream, fd)
                restore.enter_context(redirect(stream))
            try:
                raw = send(data)
            except OSError:
                failure = "lost-reply"
            except (Exception, SystemExit):
                failure = "peer-error"
        if select.select([reader], [], [], 0)[0]:
            raise Violation("noisy-peer")
    if failure:
        raise Violation(failure)
    return raw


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
    raw = send_once(send, data)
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
    evidence = "unchecked" if mode in ("readback", "replay") else "verified"
    expected = ({"error": error} if error else
                {"mode": mode, "receipt": receipt, "current": current, "selectedBytes": evidence})
    if set(reply) != {"v", "replyTo"} | expected.keys():
        raise Violation("unexpected-fields")
    for key, value in expected.items():
        if encode(reply[key]) != encode(value):
            raise Violation("wrong-" + key)
    return raw
