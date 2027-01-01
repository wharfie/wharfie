"""Count complete paired-pilot uploads before the worker can deduplicate them."""

import fcntl
import os
from pathlib import Path
import re
import signal
import stat
import sys

if __name__ == '__main__':
    # Installed separately by the operator, alongside the verified, unmodified kit.
    sys.path.insert(0, '/opt/wharfie/forge/experiments/builders')
    from worker_export import ledger_digest, MAX_UPLOADS
else:
    from hetzner.worker_export import MAX_UPLOADS

from dispatch import decode, encode, job_path, private
from supervisor import Supervisor
from worker import require, sha


class Counted(Supervisor):
    def admit(self, payload):
        # Do not log control exchanges, request bodies, paths or raw IDs. Even
        # rejected or repeated submissions with this identity must be visible.
        receipt = decode(payload)['receipt']
        key, digest = receipt['submission'], receipt['digest']
        job_path(self.root, key)
        require(re.fullmatch('[0-9a-f]{64}', digest), 'invalid request digest')
        line = (sha(encode([key, digest])) + '\n').encode('ascii')
        # Never recreate a lost journal. Installation creates it once per root.
        path = private(self.root) / 'ingress'
        fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            info = os.fstat(fd)
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                    and info.st_uid == os.getuid() and not info.st_mode & 0o077
                    and info.st_size % len(line) == 0 and info.st_size < MAX_UPLOADS * len(line),
                    'invalid or full ingress journal')
            require(os.write(fd, line) == len(line), 'short ingress write')
            os.fsync(fd)
        finally:
            os.close(fd)
        return super().admit(payload)


if __name__ == '__main__':
    os.umask(0o077)
    signal.alarm(120)
    try:
        root = Path(sys.argv[1]).resolve(strict=True)
        require(ledger_digest(root) == sys.argv[2], 'replaced service ledger')
        Counted(root).exchange(sys.stdin.buffer, sys.stdout.buffer)
    except Exception:
        sys.exit('builder request refused; inspect by submission ID')
