# Run a local activity

[CLI and runtime reference](../cli-reference.md) · Node host

```bash
wharfie app run <activity-id> --dir ./path/to/app --input '{"who":"cli-user"}'
```

With `--input`, `app run` leaves stdin alone. Otherwise it reads one UTF-8
JSON value from a pipe or redirected file until EOF. A terminal or empty
input defaults to `{}`. If you spawn the CLI with a pipe, close the writer
after sending the JSON or pass `--input` to run without waiting for EOF.

```bash
printf '%s\n' '{"who":"Zoë"}' | wharfie app run greet --dir ./path/to/app
```

To create one durable local manual run for an activity, use `wharfie ops` with
an operator-chosen idempotency identity:

```bash
wharfie ops run --activity <activity-id> --dir ./path/to/app \
  --idempotency-key <stable-key> --input '{"who":"cli-user"}'
```

The first run writes an append-only run → invocation → attempt ledger. Reusing
the same `--idempotency-key` with identical app revision, activity, input, and
caller metadata returns its durable terminal without running the activity
again. A changed request with that key fails rather than silently deduplicating.
The result table includes the operator-provided `idempotency_key` and derived
durable `run_id`.

To persist the request without claiming or running it, use `submit`:

```bash
wharfie ops submit --activity <activity-id> --dir ./path/to/app \
  --idempotency-key <stable-key> --input '{"who":"cli-user"}'
```

`submit` does not require a live worker. It either sends the request to the
matching resident through its authenticated same-principal command endpoint or
briefly acquires the local owner and appends the same `RUNNABLE` invocation
while offline. The receipt contains the exact app revision and derived run ID;
reuse the idempotency key only with the identical activity, input, and caller
metadata. It does not imply that physical execution has begun.
For packaged submission, see [run a local resident](resident.md). For machine
output, see [read a durable receipt](signals.md#read-a-durable-receipt).

For new manual `run` and `submit` requests, the compact UTF-8 JSON object
containing `input` and `callerMetadata` must fit in 960 KiB. The remaining
64 KiB of the 1 MiB start frame is reserved for dispatch information.

Durable activity runs, `submit`, [`start`](workflows.md#start-a-durable-workflow) and
[`signal`](signals.md#deliver-the-current-workflow-signal) refuse JSON options that
repeat a key or contain a number that would be rounded, before anything is
recorded. Quote 64-bit IDs and other long numbers, as in
`--input '{"orderId":"9007199254740993"}'`.
