"""Independent checks on the bytes from one process. Never print peer data."""

from decimal import Decimal, InvalidOperation
import json
import math
import re


FRAME = 1 << 20
LOGS = 8 << 20
STDOUT = 9 << 20
REQUEST = 983_040
SAFE = (1 << 53) - 1
PROTOCOL = {"protocol": "wharfie.activity", "protocolVersion": 1}
ID = re.compile(r"[a-z][a-z0-9]*(?:-[a-z0-9]+)*")


class Violation(Exception):
    """Only fixed assertion names may cross the report boundary."""


def require(condition, name):
    if not condition:
        raise Violation(name)


def _object(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), "duplicate-key")
    return result


def _number(token):
    value = float(token)
    require(math.isfinite(value), "nonfinite")
    require(value or not token.startswith("-"), "negative-zero")
    require(Decimal(token) == Decimal(repr(value)), "number-precision")
    if value.is_integer():
        require(abs(value) <= SAFE, "unsafe-integer")
        return int(value)
    return value


def depth(value, remaining):
    if isinstance(value, str):
        value.encode("utf-8")  # includes escaped lone surrogates
    if isinstance(value, (list, dict)):
        require(remaining > 0, "depth")
        if isinstance(value, dict):
            for key in value:
                key.encode("utf-8")
            value = value.values()
        for item in value:
            depth(item, remaining - 1)


def decode(raw, limit=FRAME):
    require(0 < len(raw) <= limit, "document-size")
    try:
        value = json.loads(
            raw.decode("utf-8"), object_pairs_hook=_object, parse_int=_number,
            parse_float=_number, parse_constant=_number,
        )
        depth(value, 128)
        return value
    except (ValueError, RecursionError, InvalidOperation):
        raise Violation("json") from None


def _order(key):
    if re.fullmatch(r"0|[1-9][0-9]{0,9}", key) and int(key) < 4294967295:
        return (0, int(key))
    return (1, key.encode("utf-16-be"))


def canonical(value):
    if isinstance(value, dict):
        return b"{" + b",".join(
            canonical(key) + b":" + canonical(value[key])
            for key in sorted(value, key=_order)
        ) + b"}"
    if isinstance(value, list):
        return b"[" + b",".join(map(canonical, value)) + b"]"
    if isinstance(value, float):
        # _number already converted all integral values to safe integers.
        if abs(value) >= 1e-6:
            return format(Decimal(repr(value)), "f").encode()
        mantissa, exponent = repr(value).split("e")
        return f"{mantissa}e{int(exponent):+d}".encode()
    return json.dumps(value, ensure_ascii=False, allow_nan=False).encode()


def same(actual, expected, name):
    # Python's == would equate true with 1 and false with 0.
    require(canonical(actual) == canonical(expected), name)


def frame(body):
    return len(body).to_bytes(4, "big") + body


def bodies(data):
    offset = raw = 0
    result = []
    while offset < len(data):
        require(len(data) - offset >= 4, "short-header")
        size = int.from_bytes(data[offset:offset + 4], "big")
        require(1 <= size <= FRAME, "frame-length")
        offset += 4
        require(offset + size <= len(data), "short-body")
        raw += size
        require(raw <= STDOUT, "stdout-bytes")
        require(len(result) < 257, "stdout-count")
        result.append(decode(data[offset:offset + size]))
        offset += size
    return result


def _error(error):
    require(isinstance(error, dict) and set(error) == {
        "code", "name", "message", "details"
    }, "error-shape")
    code = error["code"]
    require(isinstance(code, str) and len(code) <= 63 and ID.fullmatch(code),
            "error-code")
    name = error["name"]
    require(isinstance(name, str) and 1 <= len(name.encode()) <= 512, "error-name")
    require(isinstance(error["message"], str)
            and isinstance(error["details"], dict), "error-fields")
    depth(error["details"], 64)


def transcript(data, start, *, interrupted=False, other_fences=()):
    """Check the entire physical prefix, independently of the expected values."""
    frames = bodies(data)
    log_bytes = 0
    terminal = False
    for sequence, record in enumerate(frames, 1):
        require(not terminal, "after-terminal")
        require(isinstance(record, dict), "frame-shape")
        require(record.get("protocol") == PROTOCOL["protocol"]
                and type(record.get("protocolVersion")) is int
                and record["protocolVersion"] == 1, "protocol")
        require(record.get("attemptId") == start["attemptId"], "attempt")
        require(type(record.get("sequence")) is int
                and record["sequence"] == sequence, "sequence")
        decoded = canonical(record)
        for token in (start["fencingToken"], *other_fences):
            require(token.encode() not in decoded, "fence-leak")
        fields = set(record) - {"type", "protocol", "protocolVersion", "attemptId", "sequence"}
        kind = record.get("type")
        if kind == "log":
            require(sequence <= 256, "log-count")
            require(fields == {"level", "message", "fields"}
                    and record["level"] in ("trace", "debug", "info", "warn", "error")
                    and isinstance(record["message"], str)
                    and isinstance(record["fields"], dict), "log-shape")
            depth(record["fields"], 64)
            log_bytes += len(canonical(record))
            require(log_bytes <= LOGS, "log-bytes")
        elif kind == "completed":
            require(fields == {"result"}, "result-shape")
            depth(record["result"], 64)
            terminal = True
        elif kind in ("failed", "cancelled", "deadline-exceeded", "protocol-failed"):
            require(fields == {"error"}, "terminal-shape")
            _error(record["error"])
            terminal = True
        else:
            raise Violation("frame-type")
    require(terminal != interrupted, "unexpected-terminal" if interrupted else "missing-terminal")
    return frames
