# Blood portable operator

## Restrictive worker umask

The [private operator suite](OPERATOR.md#hosted-private-checks) runs the
[`worker-umask` trial](tests/operator.py) in both [hosted builds](../../../.github/workflows/blood-portable.yml).
It stages the ordinary handler and admits the run before spawning
`wharfie worker` with umask `0777`. The worker uses the real timer and
receives no control channel.

At each activity exec, the observer checks that the worker restored `0777`,
the activity uses `0077`, and the spool, attempt and scratch directories are
`0700`. It pins each `0600` `frames` file while live. After capture, input
replacement, verification and drain, the trial checks the empty spool,
matches both unlinked transcripts and exit receipts to the witness, and
reads the settled output from the idle store. The evidence stays private.
