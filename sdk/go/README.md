# Write a Wharfie handler in Go

Package `wharfie` declares an application and answers the host's three roles: CLI,
mapper and activity. It implements the
[portable v1 draft](../../conformance/v1/README.md) for Linux x64 with Go 1.26.12
and its standard library, and passes the
[SDK kit](../../conformance/v1/sdk/README.md) without an engine. You can't package
or run a handler on a Wharfie engine yet; see
[front-end delivery](../../docs/architecture/dual-engine-plan.md#front-end-delivery).

## Write a handler

From the top of a Wharfie checkout, copy the SDK into a new module:

```sh
mkdir ../greeter
cp -R sdk/go ../greeter/wharfie
```

Save this as `../greeter/go.mod`:

```text
module greeter

go 1.26.12

require github.com/wharfie/wharfie/sdk/go v0.0.0

replace github.com/wharfie/wharfie/sdk/go => ./wharfie
```

Save this as `../greeter/main.go`. One program declares the application and answers
all three roles:

```go
package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"

	wharfie "github.com/wharfie/wharfie/sdk/go"
)

var greeter = wharfie.App{
	ID:         "greeter",
	Activities: []string{"greet"},
	Workflows: map[string]wharfie.Workflow{
		"hello": {
			wharfie.TimerStep{ID: "wait", DelayMs: 2000},
			wharfie.ActivityStep{ID: "greet", Activity: "greet", Input: wharfie.WorkflowInput()},
		},
	},
}

func main() {
	wharfie.Main(wharfie.Handler{
		CLI:        describe,
		Mapper:     toPerson,
		Activities: map[string]wharfie.Activity{"greet": wharfie.Typed(greet)},
	})
}

func describe([]string) int {
	descriptor, err := wharfie.Describe(greeter.Contract(wharfie.M1()))
	if err == nil {
		_, err = os.Stdout.Write(descriptor)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	return 0
}

type person struct {
	Name string `json:"name"`
}

type greeting struct {
	Text string `json:"text"`
	Key  string `json:"key"`
}

func toPerson(args []string) (any, error) {
	if len(args) != 1 {
		return nil, errors.New("pass one name")
	}
	return person{Name: args[0]}, nil
}

func greet(_ context.Context, call *wharfie.Call, who person) (greeting, error) {
	if who.Name == "" {
		return greeting{}, &wharfie.Failure{Code: "bad-input", Name: "InputError", Message: "Pass a name."}
	}
	if err := call.Log(wharfie.Info, "greeting", nil); err != nil {
		return greeting{}, err
	}
	// Another system can use this to recognize a request that it has already had.
	key := strings.Join([]string{"greeter", call.RevisionID, call.RunID, call.InvocationID}, "/")
	return greeting{Text: "Hello, " + who.Name, Key: key}, nil
}
```

Build it, then play the host for the first two roles:

```sh
cd ../greeter
CGO_ENABLED=0 go build -trimpath -o greeter .
WHARFIE_NATIVE_MODE=cli ./greeter
WHARFIE_NATIVE_MODE=mapper ./greeter Ada | tail -c +5
```

The CLI prints the part of an M1 descriptor that you author. Packaging adds the
engine, locks and digests. The mapper's reply follows its four-byte length:
`{"input":{"name":"Ada"},"processVersion":1}`.

- **Declaration:** an `App` is plain data, and building one runs no activity.
  `Describe` refuses what an engine couldn't run as written. M1 accepts activity
  and timer steps, and refuses signals and timeouts. Give `Handler` a function for
  every activity that the `App` names.
- **CLI:** your ordinary command line. The SDK adds nothing to it.
- **Mapper:** turn the arguments into the workflow's input, or return an error to
  refuse them. Don't read files, settings or the clock here. A refusal exits 2 with
  nothing on stdout, as the contract requires for invalid arguments. So does a value
  that can't be sent, which is our reading of the contract.
- **Activity:** return a value or an error. The SDK calls you at most once, and not
  at all if the host has already cancelled, the deadline has passed or the activity
  has no function.

Go runs the `init` functions and package variables of everything you link, in every
role. Do nothing there that belongs to an activity.

## Inside an activity

- Pass `ctx` on and check it during long work. Once it ends, your result no longer
  matters. Only if `context.Cause(ctx)` is `wharfie.ErrCancelled` is there time to
  clean up, and the contract gives you five seconds. Otherwise return at once. The SDK can't
  stop your code. The host kills it instead, and then can't tell what it did.
- Return a `*wharfie.Failure` for an error that the host should record. For any other
  error the host gets a fixed message, and the text goes to stderr.
- Use `call.Log` for anything worth keeping. Stdin is empty and anything printed goes
  to stderr, which the host discards.
- An attempt can send 256 logs and 8 MiB of them. Each log or result must fit in a
  1 MiB frame. `Log` returns an error for one that doesn't. A result that can't be sent
  ends the attempt as `protocol-failed`, even if its work is done.
- Wait for the goroutines and child processes that you start. Once you return, `Log`
  fails and the process exits. Children can't reach the host's pipes.
- If this process is lost, the host can't tell whether an effect happened. Another
  attempt has the same revision, run and invocation IDs and a new attempt ID, so build
  an [idempotency key](../../docs/guides/rust-applications.md#use-an-idempotency-key-in-another-system)
  from those three, as `greet` does.

In a test, call the function directly with `&wharfie.Call{}`.

## When your code crashes

| Crash | Mapper | Activity |
| --- | --- | --- |
| Panic in your function | Exits 1 | `protocol-failed` |
| Panic in a goroutine that you start, or a fatal Go error | Aborts | Exits 2 with no outcome |
| Panic in `init` or a package variable | **Exits 2, like a refusal** | Exits 2 with no outcome |

The SDK can recover only the first. It writes the stack to stderr without the panic's
value, which could hold application data. Go prints the value for the others.

## Values

Inputs, results and log fields can be any types that `encoding/json` supports, nested
up to 64 levels. `Marshal` and `Unmarshal` apply the same rules to your own JSON:

- Keys must match a field exactly, including case. Unknown and repeated keys are
  refused, and so is `null` for a type that has no nil.
- Integers must be within 2^53 − 1, and no number may change when read as a double.
  There is no negative zero.
- Text must be UTF-8. Go would otherwise replace the invalid bytes.

## Build the example

[`example`](example) has the kit's [declarations](example/app/app.go),
[compiler probe](example/compiler/main.go) and [handler](example/handler/main.go).
Only the handler links the [activities](example/activities/activities.go), and neither
program needs a module other than the SDK. From the top of a checkout:

```sh
cd sdk/go/example
CGO_ENABLED=0 go build -trimpath -buildvcs=false -o "$HOME/wharfie-go-example/" ./compiler ./handler
echo '{}' | "$HOME/wharfie-go-example/compiler" m1
sha256sum "$HOME/wharfie-go-example/"*
```

Every build with the same Go version has the same bytes. Set `COMPILER_SHA256` and
`HANDLER_SHA256` to the digests from another build of the same commit, and run the kit
from the top of the checkout:

```sh
python3 -ISB conformance/v1/sdk/kit.py check --sdk go \
  --suite-sha256 "$(cat conformance/v1/sdk/suite.sha256)" \
  --compiler "$HOME/wharfie-go-example/compiler" --compiler-sha256 "$COMPILER_SHA256" \
  --handler "$HOME/wharfie-go-example/handler" --handler-sha256 "$HANDLER_SHA256"
```

The SDK's own tests cover what the kit leaves out, such as a cancel that arrives while
stdout is full. [`controls.py`](controls.py) takes out one guard at a time to show that
they would notice:

```sh
cd sdk/go
go test ./...
go -C example test ./...
python3 -I controls.py "$(mktemp -d)/controls"
```

[Portable SDK Go](../../.github/workflows/portable-sdk-go.yml) runs every command in
this guide.
