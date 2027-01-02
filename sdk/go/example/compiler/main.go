// Command compiler is a test-only probe for the SDK kit: compiler m1, or compiler local. It lays the
// JSON object on stdin over the authored contract, then lets the SDK accept or refuse the result.
package main

import (
	"errors"
	"fmt"
	"io"
	"maps"
	"os"

	wharfie "github.com/wharfie/wharfie/sdk/go"
	"github.com/wharfie/wharfie/sdk/go/example/app"
)

const maxBytes = 1 << 20

func main() {
	output, err := compile(os.Args[1:], os.Stdin)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(64)
	}
	if _, err := os.Stdout.Write(output); err != nil {
		os.Exit(1)
	}
}

func compile(args []string, stdin io.Reader) ([]byte, error) {
	if len(args) != 1 {
		return nil, errors.New("expected m1 or local")
	}
	data, err := io.ReadAll(io.LimitReader(stdin, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxBytes {
		return nil, errors.New("the changes exceed 1 MiB")
	}
	// The SDK reads the changes too, so a repeated key reaches its refusal.
	var changes map[string]any
	if err := wharfie.Unmarshal(data, &changes); err != nil {
		return nil, err
	}
	if changes == nil {
		return nil, errors.New("expected an object")
	}
	switch args[0] {
	case "m1":
		contract := app.SteadyFile.Contract(wharfie.M1())
		maps.Copy(contract, changes)
		return wharfie.Describe(contract)
	case "local":
		contract := app.SDKExample.Contract(local)
		maps.Copy(contract, changes)
		if err := wharfie.Check(contract, local); err != nil {
			return nil, err
		}
		output, err := wharfie.Marshal(map[string]any{
			"kind": "wharfie.sdk.example", "exampleVersion": 1, "contract": contract,
		})
		if len(output) > maxBytes {
			return nil, errors.New("the declaration exceeds 1 MiB")
		}
		return output, err
	}
	return nil, errors.New("expected m1 or local")
}

// local is the kit's vocabulary for every feature at once. It is never a production profile.
var local = map[string]any{
	"capabilities": []string{
		"cancel", "deadline", "linear", "logs", "signal", "timer", "unsafe-activity",
	},
	"processVersion":  1,
	"protocolVersion": 1,
	"roles":           map[string]string{"cli": "handler", "mapper": "handler", "activity": "handler"},
	"settings":        []string{"WHARFIE_SETTING_WITNESS"},
}
