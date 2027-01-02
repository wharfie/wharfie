// Package activities has the example's activities, with the journals through which the SDK kit
// watches them.
package activities

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	wharfie "github.com/wharfie/wharfie/sdk/go"
)

// All has the activities of both applications.
var All = map[string]wharfie.Activity{
	"burst":     entered(burst),
	"canonical": entered(canonical),
	"capture":   entered(capture),
	"echo":      entered(echo),
	"fail":      entered(fail),
	"note":      entered(note),
	"pause":     entered(pause),
	"verify":    entered(verify),
	"write":     entered(write),
}

// Go runs every linked package's init in every role. This one is here only to show the kit when a
// host starts an activity process, so it must do nothing for the CLI and the mapper.
func init() {
	if os.Getenv("WHARFIE_NATIVE_MODE") != "activity" {
		return
	}
	if err := mark("init", map[string]any{"pid": os.Getpid()}); err != nil {
		panic(err)
	}
}

type file struct {
	Path   string `json:"path"`
	Bytes  int    `json:"bytes"`
	SHA256 string `json:"sha256"`
}

type target struct {
	Path string `json:"path"`
}

type comparison struct {
	Original file `json:"original"`
	Current  file `json:"current"`
	Stable   bool `json:"stable"`
}

func capture(_ context.Context, _ *wharfie.Call, input target) (file, error) {
	data, err := os.ReadFile(input.Path)
	sum := sha256.Sum256(data)
	return file{input.Path, len(data), hex.EncodeToString(sum[:])}, err
}

func verify(ctx context.Context, call *wharfie.Call, original file) (comparison, error) {
	current, err := capture(ctx, call, target{original.Path})
	return comparison{original, current, current == original}, err
}

func burst(_ context.Context, call *wharfie.Call, input struct {
	Logs []int `json:"logs"`
	Tail int   `json:"tail"`
}) (string, error) {
	for _, size := range input.Logs {
		if err := call.Log(wharfie.Info, strings.Repeat("x", size), nil); err != nil {
			return "", err
		}
	}
	return strings.Repeat("x", input.Tail), nil
}

func canonical(_ context.Context, _ *wharfie.Call, input any) (string, error) {
	text, err := wharfie.Marshal(input)
	return string(text), err
}

func echo(_ context.Context, _ *wharfie.Call, input any) (any, error) {
	return input, nil
}

func fail(context.Context, *wharfie.Call, any) (any, error) {
	return nil, &wharfie.Failure{
		Code: "bad-input", Name: "InputError", Message: "bad input", Details: map[string]any{"at": 2},
	}
}

func note(_ context.Context, call *wharfie.Call, signal map[string]any) (any, error) {
	return signal, call.Log(wharfie.Info, "approved", signal)
}

func pause(ctx context.Context, call *wharfie.Call, how string) (string, error) {
	deadline, _ := ctx.Deadline()
	switch how {
	case "return":
		sleepUntil(deadline.Add(25 * time.Millisecond))
		return "finished", nil
	case "expire":
	case "pressure":
		if err := call.Log(wharfie.Info, "ready"+strings.Repeat("x", 65536), nil); err != nil {
			return "", err
		}
	default:
		if err := call.Log(wharfie.Info, "ready", nil); err != nil {
			return "", err
		}
	}
	<-ctx.Done()
	if context.Cause(ctx) != wharfie.ErrCancelled {
		return "", ctx.Err()
	}
	if how == "across" {
		sleepUntil(deadline)
	}
	return "", call.Log(wharfie.Info, "cleanup", nil)
}

func sleepUntil(deadline time.Time) {
	for time.Now().Before(deadline) {
		time.Sleep(time.Until(deadline))
	}
}

// write isn't idempotent, so a host that loses this process can't know whether it happened.
func write(ctx context.Context, call *wharfie.Call, value string) (string, error) {
	if err := call.Log(wharfie.Info, "before", nil); err != nil {
		return "", err
	}
	if err := hold(ctx, "hold-before"); err != nil {
		return "", err
	}
	row := map[string]any{"attemptId": call.AttemptID, "value": value}
	if err := mark("destination", row); err != nil {
		return "", err
	}
	if _, err := os.Stat(witness("hold-after")); err == nil {
		if err := startHelper(); err != nil {
			return "", err
		}
	}
	if err := call.Log(wharfie.Info, "after", nil); err != nil {
		return "", err
	}
	return "posted", hold(ctx, "hold-after")
}

// hold waits until the kit removes gate.
func hold(ctx context.Context, gate string) error {
	for {
		_, err := os.Stat(witness(gate))
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(20 * time.Millisecond):
		}
	}
}

// startHelper leaves a process running in this process group. The kit checks that it can find and
// end it. A real activity waits for its helpers.
func startHelper() error {
	self, err := os.Executable()
	if err != nil {
		return err
	}
	helper := exec.Command(self, "--helper")
	helper.Env = []string{}
	if err := helper.Start(); err != nil {
		return err
	}
	return mark("helper", map[string]any{"pid": helper.Process.Pid})
}

// entered records each call before its activity starts.
func entered[In, Out any](
	run func(context.Context, *wharfie.Call, In) (Out, error),
) wharfie.Activity {
	return wharfie.Typed(func(ctx context.Context, call *wharfie.Call, input In) (Out, error) {
		row := map[string]any{"activityId": call.Activity, "attemptId": call.AttemptID}
		if err := mark("entries", row); err != nil {
			var none Out
			return none, err
		}
		return run(ctx, call, input)
	})
}

func witness(name string) string {
	return filepath.Join(os.Getenv("WHARFIE_SETTING_WITNESS"), name)
}

// mark appends and syncs one compact row.
func mark(journal string, row map[string]any) error {
	line, err := wharfie.Marshal(row)
	if err != nil {
		return err
	}
	out, err := os.OpenFile(witness(journal), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, err = out.Write(append(line, '\n'))
	return errors.Join(err, out.Sync(), out.Close())
}
