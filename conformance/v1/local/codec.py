"""Test-only checks on exact JSON fixture bytes (Python standard library)."""

import json
import math
from dataclasses import is_dataclass
from decimal import Decimal, InvalidOperation

SAFE = 9007199254740991


class Refusal(ValueError):
    """Only this named rejection, never an arbitrary exception, satisfies a probe."""


def require(condition, reason):
    if not condition:
        raise Refusal(reason)


def exact(actual, expected):
    """Compare decoded values and private records containing tuples or raw bytes."""
    # decode normalizes equivalent decimals. Python equality alone also
    # equates true with 1 and false with 0, even inside a list of records.
    if type(actual) is not type(expected):
        return False
    if isinstance(expected, dict):
        return actual.keys() == expected.keys() and all(
            type(k) is str and exact(actual[k], v) for k, v in expected.items())
    if isinstance(expected, (list, tuple)):
        return len(actual) == len(expected) and all(
            exact(a, b) for a, b in zip(actual, expected, strict=True))
    if is_dataclass(expected):
        return exact(vars(actual), vars(expected))
    return actual == expected


def rejects(reason, call, *args):
    try:
        call(*args)
    except Refusal as exc:
        if exc.args != (reason,):
            raise AssertionError(f"expected {reason}, saw {exc}") from exc
    else:
        raise AssertionError(f"accepted {reason}")


def number(token):
    # Compare decimal values, not two roundings to the same float.
    try:
        exact = Decimal(token)
    except InvalidOperation:
        raise Refusal("number") from None
    require(exact.is_finite(), "number")
    require(not (exact.is_zero() and exact.is_signed()), "negative-zero")
    if exact == exact.to_integral_value():
        require(-SAFE <= exact <= SAFE, "unsafe")
        return int(exact)
    value = float(token)
    require(math.isfinite(value) and exact == Decimal(repr(value)), "rounded")
    return value


def fields(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "duplicate")
        result[key] = value
    return result


def depth(value):
    if isinstance(value, str):
        try:
            value.encode("utf-8")
        except UnicodeEncodeError:
            raise Refusal("surrogate") from None
    if isinstance(value, dict):
        for key in value:
            depth(key)
        value = list(value.values())
    if isinstance(value, list):
        return 1 + max(map(depth, value), default=0)
    return 0


def decode(raw):
    try:
        text = raw.decode("utf-8", errors="strict")
        value = json.loads(text, object_pairs_hook=fields, parse_int=number,
                           parse_float=number, parse_constant=number)
    except UnicodeDecodeError:
        raise Refusal("utf8") from None
    except json.JSONDecodeError:
        raise Refusal("syntax") from None
    except RecursionError:
        raise Refusal("document-depth") from None
    require(depth(value) <= 128, "document-depth")
    return value


def authored(value):
    require(depth(value) <= 64, "authored-depth")
    return value


def order(key):
    if key.isascii() and key.isdigit() and len(key) <= 10:
        n = int(key)
        if str(n) == key and n < 4294967295:
            return (0, n)
    return (1, key.encode("utf-16-be"))


def canonical(value, *, ascii_only=False):
    if isinstance(value, list):
        return b"[" + b",".join(canonical(v, ascii_only=ascii_only) for v in value) + b"]"
    if isinstance(value, dict):
        items = (canonical(k, ascii_only=ascii_only) + b":" + canonical(value[k], ascii_only=ascii_only)
                 for k in sorted(value, key=order))
        return b"{" + b",".join(items) + b"}"
    if isinstance(value, float):
        # Integral exponents >= 21 were already refused. repr supplies
        # shortest round-trip digits, but not the portable cutover or padding.
        decimal = Decimal(repr(value))
        if abs(value) >= 1e-6:
            return format(decimal, "f").encode()
        digits, exponent = format(decimal, "e").split("e")
        return f"{digits}e{int(exponent):+d}".encode()
    return json.dumps(value, ensure_ascii=ascii_only, allow_nan=False).encode()
