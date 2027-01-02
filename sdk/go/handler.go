// Package wharfie declares an application and answers a Wharfie host for it, as one program in
// three roles: an ordinary command line, a pure mapper and typed activities.
//
// It follows the draft portable contract in conformance/v1 of the Wharfie repository. The engine
// that schedules the work, keeps its state and decides what to repeat is a separate program.
package wharfie

import (
	"context"
	"errors"
	"fmt"
	"os"
	"runtime/debug"
	"syscall"
)

// A Handler is the code behind an [App]. The host starts a new process for every call.
type Handler struct {
	// CLI is the ordinary command line. It returns the exit status.
	CLI func(args []string) int
	// Mapper turns command-line arguments into a workflow's input, which [Marshal] must accept with
	// at most 64 levels. Return an error to refuse the arguments. A host may call it at any time, so
	// don't read files, settings or the clock here.
	Mapper func(args []string) (any, error)
	// Activities has a function for each activity that the App declares.
	Activities map[string]Activity
}

// An Activity is a function that [Typed] has wrapped.
type Activity struct {
	run func(ctx context.Context, call *Call, input any) (any, error)
}

// Typed wraps an activity with its own input and result types. The input follows the rules of
// [Unmarshal], and one that doesn't fit fails the call before run sees it. The result must be a value
// that [Marshal] accepts, with at most 64 levels.
func Typed[In, Out any](run func(ctx context.Context, call *Call, input In) (Out, error)) Activity {
	return Activity{func(ctx context.Context, call *Call, tree any) (any, error) {
		var input In
		if err := convert(tree, &input); err != nil {
			return nil, &Failure{Code: "invalid-input", Name: "InputError", Message: err.Error()}
		}
		return run(ctx, call, input)
	}}
}

// A Failure is an error that the host records. Leave secrets out of it. The host gets only a fixed
// message for any other error, and its text goes to stderr.
type Failure struct {
	// Code is 1 to 63 lowercase letters and digits, in words joined by single hyphens.
	Code string
	// Name is at most 512 bytes. ActivityError if empty.
	Name    string
	Message string
	Details map[string]any
}

func (f *Failure) Error() string { return f.Message }

// Exit statuses.
const (
	statusCrash   = 1
	statusRefused = 2 // the contract's status for a mapper's invalid arguments
	statusInvalid = 64
)

// Main answers the host in the role that WHARFIE_NATIVE_MODE names, and exits.
func Main(h Handler) {
	os.Exit(h.main(os.Getenv("WHARFIE_NATIVE_MODE"), os.Args[1:]))
}

func (h Handler) main(role string, args []string) int {
	switch role {
	case "cli":
		return h.CLI(args)
	case "mapper":
		return h.mapper(args)
	case "activity":
		return h.activity(args)
	}
	fmt.Fprintln(os.Stderr, "wharfie: a host starts this program and sets WHARFIE_NATIVE_MODE")
	return statusInvalid
}

func (h Handler) mapper(args []string) int {
	// Go exits with status 2 after a crash that guard can't recover, which would look like a refusal.
	// Abort instead.
	debug.SetTraceback("crash")
	output, err := take(1, 2)
	if err != nil {
		return crash(err)
	}
	var reply []byte
	if !guard(func() {
		input, err := h.Mapper(args)
		if err == nil {
			reply, err = mapped(input)
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, "wharfie: the mapper refused its arguments:", err)
		}
	}) {
		return statusCrash
	}
	if reply == nil {
		return statusRefused
	}
	if _, err := os.NewFile(uintptr(output), "host").Write(reply); err != nil {
		return crash(err)
	}
	return 0
}

func mapped(input any) ([]byte, error) {
	tree, err := normalize(input)
	if err != nil {
		return nil, err
	}
	if !within(tree, maxNesting) {
		return nil, errors.New("the input has more than 64 levels")
	}
	reply := encodeFrame(map[string]any{"processVersion": 1.0, "input": tree})
	if reply == nil {
		return nil, errors.New("the reply exceeds 1 MiB")
	}
	return reply, nil
}

func (h Handler) activity(args []string) int {
	if len(args) > 0 {
		return statusInvalid
	}
	null, err := os.Open(os.DevNull)
	if err != nil {
		return crash(err)
	}
	input, err := pipe(0, int(null.Fd()))
	if err != nil {
		return crash(err)
	}
	output, err := pipe(1, 2)
	if err != nil {
		return crash(err)
	}
	return serve(input, output, h.Activities)
}

func crash(err error) int {
	fmt.Fprintln(os.Stderr, "wharfie:", err)
	return statusCrash
}

// guard runs the author's code on a goroutine of its own and reports whether it returned, rather than
// panicked or called runtime.Goexit. Nothing can recover a panic in a goroutine that the author starts.
func guard(run func()) bool {
	returned := make(chan bool)
	go func() {
		ok := false
		defer func() {
			if !ok {
				// Print the stack alone, because the panic's value may hold application data.
				_ = recover()
				fmt.Fprintf(os.Stderr, "wharfie: the handler crashed\n%s", debug.Stack())
			}
			returned <- ok
		}()
		run()
		ok = true
	}()
	return <-returned
}

// take keeps one of the host's pipes for the SDK alone, and puts a copy of descriptor instead in its
// place. Then nothing that prints, and no child process, can reach the pipe.
func take(fd, instead int) (int, error) {
	syscall.ForkLock.RLock()
	own, err := syscall.Dup(fd)
	if err == nil {
		syscall.CloseOnExec(own)
	}
	syscall.ForkLock.RUnlock()
	if err != nil {
		return 0, err
	}
	return own, syscall.Dup2(instead, fd)
}

// pipe takes a pipe and lets Go's poller wait for it, so that the SDK never blocks in a read or write.
func pipe(fd, instead int) (syscall.RawConn, error) {
	own, err := take(fd, instead)
	if err != nil {
		return nil, err
	}
	if err := syscall.SetNonblock(own, true); err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(own), "host").SyscallConn()
}
