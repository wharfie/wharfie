"""Offline receiving end of the linked count-words experiment. Never executes input."""

from contextlib import ExitStack
import hashlib
import os
from pathlib import Path
import re
import secrets
import stat
import struct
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
            and kind in (2, 3) and machine == 62 and version == 1 and entry != 0
            and hsize == HEADER.size and psize == PROGRAM.size and 0 < count <= 256
            and offset >= hsize and offset + count * psize <= size, 'wrong ELF target or layout')
    loader = False
    executable = False
    for i in range(count):
        stream.seek(offset + i * psize)
        typ, flags, start, address, _, length, memory, align = PROGRAM.unpack(stream.read(psize))
        require(start + length <= size, 'truncated segment')
        if typ == 3:
            require(not loader and length == len(LOADER), 'invalid interpreter')
            stream.seek(start)
            require(stream.read(length) == LOADER, 'wrong interpreter')
            loader = True
        if typ == 1:
            # Even with five-level paging, Linux x86-64 user addresses fit in
            # 56 bits. File and virtual offsets must agree within a page.
            require(memory >= length and address + memory <= 1 << 56
                    and align & (align - 1) == 0 and (address - start) % max(4096, align) == 0,
                    'invalid load segment')
            if flags & 1 and address <= entry < address + length:
                executable = True
    require(loader and executable, 'missing interpreter or executable entry')


def check_artifact(receipt, expected):
    """Bind a supervisor receipt to the requested build, independent of file transfer."""
    require(set(expected) == {'attempt', 'submission', 'source', 'image', 'recipe', 'target'}
            and expected['recipe'] == RECIPE and expected['target'] == TARGET
            and re.fullmatch('[a-zA-Z0-9][a-zA-Z0-9-]{0,79}', expected['submission'])
            and re.fullmatch('[a-f0-9]{32}', expected['attempt'])
            and all(re.fullmatch(HEX, expected[k]) for k in ('source', 'image')),
            'invalid requested build')
    require(isinstance(receipt, dict) and set(receipt) == set(expected) | {'kind', 'size', 'sha256', 'expires'}
            and receipt['kind'] == 'wharfie.builder.executable.v1'
            and all(receipt[k] == v for k, v in expected.items())
            and type(receipt['size']) is int and 0 < receipt['size'] <= MAX_BYTES
            and type(receipt['expires']) is int and re.fullmatch(HEX, receipt['sha256']),
            'wrong executable receipt')


def destination_path(destination):
    dest = Path(destination)
    require(dest.name not in ('', '.', '..') and not str(destination).endswith(os.sep),
            'invalid destination')
    return dest


def receive(stream, receipt, expected, current, destination, clock=time.time):
    """Copy into an operator-owned private directory. The supervisor supplies trusted receipts.

    `current()` returns the immutable winning receipt, never a pending upload.
    The trusted caller supplies the expected request and attempt independently.
    Do not use a worker's own assertion of completion as authority.
    """
    dest = destination_path(destination)
    receipt = dict(receipt)
    check_artifact(receipt, expected)

    def authorize():
        require(current() == receipt and clock() < receipt['expires'], 'not the current live winner')

    authorize()
    parent = dest.parent.lstat()
    require(stat.S_ISDIR(parent.st_mode) and parent.st_uid == os.geteuid()
            and parent.st_mode & 0o077 == 0, 'destination directory must be private')
    # Keep creation, publication and cleanup in the directory we checked, even
    # if its pathname is moved while the stream or supervisor is blocking.
    with ExitStack() as cleanup:
        directory = os.open(dest.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        cleanup.callback(os.close, directory)
        require(os.path.samestat(parent, os.fstat(directory)), 'destination directory changed')
        name = '.receive-' + secrets.token_hex(16)
        fd = os.open(name, os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory)
        cleanup.callback(os.unlink, name, dir_fd=directory)
        stage = cleanup.enter_context(os.fdopen(fd, 'w+b'))
        digest = hashlib.sha256()
        remaining = receipt['size']
        while remaining:
            limit = min(remaining, 65536)
            chunk = stream.read(limit)
            require(type(chunk) is bytes and 0 < len(chunk) <= limit,
                    'incomplete or excessive transfer')
            digest.update(chunk)
            stage.write(chunk)
            remaining -= len(chunk)
        require(stream.read(1) == b'' and digest.hexdigest() == receipt['sha256'], 'wrong bytes')
        stage.flush()
        native(stage, receipt['size'])
        os.fchmod(stage.fileno(), 0o700)
        os.fsync(stage.fileno())
        authorize()
        now = dest.parent.lstat()
        require(os.path.samestat(parent, now) and now.st_uid == os.geteuid()
                and now.st_mode & 0o077 == 0, 'destination directory changed')
        require(os.path.samestat(os.fstat(fd), os.stat(name, dir_fd=directory, follow_symlinks=False)),
                'staged file changed')
        # Linux won't execute a file while a writable descriptor is open.
        stage.close()
        # Atomic create without replacing any prior file or following a symlink.
        os.link(name, dest.name, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
    return dest
