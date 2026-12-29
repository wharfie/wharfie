"""Offline receiving end of the linked count-words experiment. Never executes input."""

import hashlib
import os
from pathlib import Path
import re
import stat
import struct
import tempfile
import time


RECIPE = 'count-words/resident-build-v1'
TARGET = 'x86_64-unknown-linux-gnu'
LOADER = b'/lib64/ld-linux-x86-64.so.2\0'
MAX_BYTES = 128 * 1024 * 1024
HEX = '[0-9a-f]{64}'
HEADER = struct.Struct('<16sHHIQQQIHHHHHH')
PROGRAM = struct.Struct('<IIQQQQQQ')


def require(valid, reason):
    if not valid:
        raise ValueError(reason)


def native(stream, size):
    """Reject non-executable ELF layouts and the wrong dynamic loader without running them."""
    stream.seek(0)
    require(size >= HEADER.size, 'short ELF')
    ident, kind, machine, version, entry, offset, _, _, hsize, psize, count, *_ = HEADER.unpack(
        stream.read(HEADER.size))
    require(ident[:7] == b'\x7fELF\x02\x01\x01' and ident[7] in (0, 3)
            and kind in (2, 3) and machine == 62 and version == 1
            and hsize == HEADER.size and psize == PROGRAM.size and 0 < count <= 256
            and offset >= hsize and offset + count * psize <= size, 'wrong ELF target or layout')
    loader = False
    executable = False
    for i in range(count):
        stream.seek(offset + i * psize)
        typ, flags, start, address, _, length, memory, _ = PROGRAM.unpack(stream.read(psize))
        require(start + length <= size, 'truncated segment')
        if typ == 3:
            require(not loader and length == len(LOADER), 'invalid interpreter')
            stream.seek(start)
            require(stream.read(length) == LOADER, 'wrong interpreter')
            loader = True
        if typ == 1:
            require(memory >= length, 'invalid load segment')
            if flags & 1 and address <= entry < address + length:
                executable = True
    require(loader and executable, 'missing interpreter or executable entry')


def receive(stream, receipt, expected, current, destination, clock=time.time):
    """Copy into an operator-owned private directory. The supervisor supplies trusted receipts.

    `current()` returns the immutable winning receipt, never a pending upload.
    The trusted caller supplies the expected request and attempt independently.
    Do not use a worker's own assertion of completion as authority.
    """
    require(set(expected) == {'attempt', 'submission', 'source', 'image', 'recipe', 'target'}
            and expected['recipe'] == RECIPE and expected['target'] == TARGET
            and re.fullmatch('[a-zA-Z0-9][a-zA-Z0-9-]{0,79}', expected['submission'])
            and re.fullmatch('[a-f0-9]{32}', expected['attempt'])
            and all(re.fullmatch(HEX, expected[k]) for k in ('source', 'image')),
            'invalid requested build')
    receipt = dict(receipt)
    require(set(receipt) == set(expected) | {'kind', 'size', 'sha256', 'expires'}
            and receipt['kind'] == 'wharfie.builder.executable.v1'
            and all(receipt[k] == v for k, v in expected.items())
            and type(receipt['size']) is int and 0 < receipt['size'] <= MAX_BYTES
            and type(receipt['expires']) is int and re.fullmatch(HEX, receipt['sha256']),
            'wrong executable receipt')

    def authorize():
        require(current() == receipt and clock() < receipt['expires'], 'not the current live winner')

    authorize()
    dest = Path(destination)
    parent = dest.parent.lstat()
    require(stat.S_ISDIR(parent.st_mode) and parent.st_uid == os.geteuid()
            and parent.st_mode & 0o077 == 0, 'destination directory must be private')
    with tempfile.NamedTemporaryFile(dir=dest.parent, prefix='.receive-') as stage:
        digest = hashlib.sha256()
        remaining = receipt['size']
        while remaining:
            chunk = stream.read(min(remaining, 65536))
            require(chunk and len(chunk) <= remaining, 'incomplete or excessive transfer')
            digest.update(chunk)
            stage.write(chunk)
            remaining -= len(chunk)
        require(stream.read(1) == b'' and digest.hexdigest() == receipt['sha256'], 'wrong bytes')
        stage.flush()
        native(stage, receipt['size'])
        os.fchmod(stage.fileno(), 0o700)
        os.fsync(stage.fileno())
        authorize()
        # Atomic create without replacing any prior file or following a symlink.
        os.link(stage.name, dest)
    return dest
