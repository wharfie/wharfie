# Native activity protocol

This describes how the Node package host runs a program written in any language
as one Wharfie activity attempt on macOS or Linux. Use it to write an SDK or a program that
speaks the protocol itself. To declare and package that program, see
[native applications](native-applications.md). The frames are
[Activity Protocol v1](../architecture/decisions/0010-versioned-activity-attempt-protocol.md);
supervision extends
[local helpers](../architecture/decisions/0044-supervised-local-activity-helpers.md).

## Process

Each attempt starts a new process:

- It has no arguments, and `WHARFIE_NATIVE_MODE=activity` is the only
  environment variable the host sets. There is no `PATH`, `HOME` or `TMPDIR`.
- The working directory is private scratch, removed after the attempt.
- Stdin and stdout belong to the protocol. Never print to stdout.
- Stderr is discarded. Use a log frame for anything worth keeping.

Keep every descendant in the program's process group. The host ends the group
when the program exits, so work left running in the background is killed. A
descendant that starts a new session escapes supervision.

## Frames

A frame is a 4-byte big-endian unsigned length, then that many bytes of UTF-8
JSON. The length must be from 1 to 1,048,576. There is no greeting,
acknowledgement or newline.

1. The host sends one `start` frame, and can later send one `cancel`.
2. The program sends zero or more `log` frames, then exactly one terminal:
   `completed`, `failed`, `cancelled`, `deadline-exceeded` or
   `protocol-failed`. Each carries the `attemptId` from `start` and the next
   `sequence`, beginning at 1.
3. The program exits with status 0, even after `failed`. It has five seconds,
   and should not wait for the end of stdin.

For example, these are the bodies of a whole successful conversation:

```json
{"protocol":"wharfie.activity","protocolVersion":1,"type":"start","revisionId":"wrv1_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","activityId":"count","runId":"run-1","invocationId":"invocation-1","attemptId":"attempt-1","fencingToken":"fence-1","input":["a","b"],"caller":{"metadata":{}}}
{"protocol":"wharfie.activity","protocolVersion":1,"type":"log","attemptId":"attempt-1","sequence":1,"level":"info","message":"Counting","fields":{}}
{"protocol":"wharfie.activity","protocolVersion":1,"type":"completed","attemptId":"attempt-1","sequence":2,"result":2}
```

Every field below is required, and any other field is an error:

| Frame                | Fields besides `protocol`, `protocolVersion`, `type` and `attemptId` |
| -------------------- | -------------------------------------------------------------------- |
| `cancel` (from host) | `reason`, an error object                                            |
| `log`                | `sequence`, `level`, `message` and `fields`, an object               |
| `completed`          | `sequence` and `result`, any JSON value                              |
| Other terminals      | `sequence` and `error`, an error object                              |

`level` is `trace`, `debug`, `info`, `warn` or `error`. An error object has
exactly these fields:

```json
{
  "code": "missing-name",
  "name": "InputError",
  "message": "A name is required.",
  "details": {}
}
```

`code` is 1 to 63 lowercase letters and digits, starting with a letter, in words
joined by single hyphens. `NO_NAME` is an error. `name` is 1 to 512 bytes and
`details` is an object. `start` also has `deadlineUnixMs` when the step has a
`timeoutMs`. Ignore the `start` fields you don't need.

Both sides reject repeated keys, unpaired surrogates, negative zero, more than
128 levels of nesting and whole numbers beyond 2^53 − 1, including `1e20`. Write
other numbers with the fewest digits that read back as the same double, as most
JSON encoders do. C's `%.17g` writes `0.1` as `0.10000000000000001`, which is an
error. An input that breaks these rules fails with
`native-activity-input-unsupported` before the program starts.

A reply that breaks any rule here is a transport failure, even if the work
succeeded. Check values that your program doesn't control before starting work.

On the Node host, two separate limits apply per attempt: durable log retention
allows at most 256 `log` frames and 8 MiB of cumulative canonical compact JSON
log payloads, while the stdout wire cap allows at most 257 frames and 9 MiB of
raw frame payloads including the terminal frame (with up to 257 four-byte
length prefixes counted separately). Exceeding either limit leaves the attempt
without a committed outcome. The Node package host ends a program that sends
`effect-request`. The Node-free Rust resident also supports the
`activity-effects` role for
[opted-in direct activities](rust-applications.md#write-application-state). The
SDK sends sequenced `effect-request` frames and waits for the resident's
matching `effect-result` before continuing. Ordinary `activity` mode does not
grant this capability.

If cancellation wins before a managed write starts, the SDK can answer the
`cancel` with `cancelled` while its request is pending. A write already
recorded by the host still requires its matching reply in the transcript.
After a resident crash, the guard closes the input if a start frame or reply
may be incomplete. It never resends the frame: the whole message might
already have reached the activity. A complete terminal can still be recovered.

## Interruption

The host sends `cancel` when an operator cancels the attempt. It does not
announce the deadline: compare the clock with `deadlineUnixMs` from `start`.
Answer either with the matching terminal within 250 ms for the Node package
host. The Node-free Rust resident allows five seconds. Logs are still
accepted during that time. A `deadline-exceeded`
sent before the deadline is an error, so check the clock again after a timer.

On the Node host an interruption owns the outcome. If `completed` or `failed`
crosses it, the attempt is still reported as `cancelled` or `deadline-exceeded`.
The Node-free resident preserves a verified terminal that crossed a cancellation
request and stops before any successor. Killing a process alone cannot establish
a terminal. See [cancel a run](rust-operations.md#cancel-a-run).

## Outcomes

The host reports an outcome after the terminal, status 0, the end of stdout
and confirmed exit of the process group. The `code`, `name`, `message` and
`details` of a `failed` error are shown to operators and retained like those
of an exception from a Node activity, so keep secrets out of them.

After the program exits, the Node host allows up to 60 seconds to confirm that
the group is gone. A cancellation or expired deadline shortens that wait to
at most five seconds, even if the program already sent a terminal. An
unconfirmed exit leaves the attempt uncertain.

Anything else is a transport failure without a terminal: a crash, a nonzero
status, a malformed or extra byte, or an ignored interruption. The program may
have done its work, so Wharfie never retries it on this evidence. `inspect`
shows [the failure's category](cli-reference.md), such as
`native-program-failed` or `protocol-invalid`.

## Adapter

Packaging a [`wharfie.app.json`](native-applications.md) generates the adapter,
so applications don't write one. It is built on
`src/core/lib/code-execution/native-activity.js`, which is internal and bundles
without other Wharfie modules:

```js
export const activity = (input, runtime) =>
  runNativeActivity({ executable, input, runtime });
```

- Run it in a prepared worker. The worker's host starts the program, so it
  survives neither the worker nor the host. Without one, the call fails with
  `native-activity-unavailable`.
- Verify the program's bytes first. Put it in a directory with mode 0700, as
  a regular file that only its owner can write, with one link and no `=` in
  its path. `process.cwd()` in a worker is suitable scratch.
- Pass `input` as received, return the result and let errors propagate. The
  host refuses an outcome that differs from the program's.
- Don't call `runtime.logger`. Only the program's own logs are accepted.
