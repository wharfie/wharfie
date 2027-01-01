"""Private registered-service observations. No request, log or diagnostic bodies."""

import os
from pathlib import Path
import re
import tempfile
import time

from dispatch import encode, private
from worker import sha


class Timeline:
    def __init__(self, root, registered):
        self.points = {}
        self.directory = None
        if registered:
            try:
                self.directory = private(root / 'timing')
            except (OSError, ValueError):
                pass

    def __call__(self, label):
        if self.directory and len(self.points) < 32:
            self.points.setdefault(label, time.monotonic_ns() // 1000)

    def save(self, operation, row, plan):
        if self.directory is None:
            return
        # A failed observation must never roll back a settlement, obscure
        # its acknowledgement or turn a replay into another measurement.
        try:
            attempt = row['attempt']
            if not re.fullmatch('[0-9a-f]{32}', attempt):
                return
            value = dict(kind='wharfie.builder.worker-timing', schemaVersion=1,
                         operation=operation, attempt=attempt, submission=row['submission'],
                         requestDigest=row['digest'], sourceDigest=sha(encode(plan['manifest'])),
                         boot=Path('/proc/sys/kernel/random/boot_id').read_text().strip(),
                         pointsUs=self.points)
            path = private(self.directory) / f'{attempt}-{operation}.json'
            # A collector can see the settlement before this write. Publish
            # only a complete file, without replacing an earlier observation.
            with tempfile.NamedTemporaryFile(dir=path.parent, prefix='.timing-') as output:
                output.write(encode(value))
                output.flush()
                os.link(output.name, path)
        except (OSError, ValueError):
            pass
