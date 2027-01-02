package wharfie

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

// TestMain lets the test binary answer as a handler, so that a test can start it like a host does.
func TestMain(m *testing.M) {
	if os.Getenv("WHARFIE_NATIVE_MODE") != "" {
		Main(Handler{
			CLI:        func(args []string) int { return len(args) },
			Mapper:     func(args []string) (any, error) { return mapperCases[args[0]]() },
			Activities: odd,
		})
	}
	m.Run()
}

// Nothing can guard what runs before main.
func init() {
	if os.Getenv("WHARFIE_NATIVE_MODE") != "" && len(os.Args) > 1 && os.Args[1] == "init" {
		panic("in an init function")
	}
}

// answer starts a handler in one role. Its stdin stays open until it exits.
func answer(t *testing.T, role string, stdin []byte, args ...string) (stdout []byte, stderr string, status int) {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithTimeout(t.Context(), 20*time.Second)
	defer stop()
	handler := exec.CommandContext(ctx, self, args...)
	handler.Env = []string{"WHARFIE_NATIVE_MODE=" + role}
	// Something else holds the pipes if they are still open this long after the handler's exit.
	handler.WaitDelay = 3 * time.Second
	var out, log bytes.Buffer
	handler.Stdout, handler.Stderr = &out, &log
	input, err := handler.StdinPipe()
	if err == nil {
		err = handler.Start()
	}
	if err != nil {
		t.Fatal(err)
	}
	_, _ = input.Write(stdin) // it may have refused to read
	if err := handler.Wait(); errors.Is(err, exec.ErrWaitDelay) || ctx.Err() != nil {
		t.Fatalf("the handler or its pipes stayed open: %v", err)
	}
	return out.Bytes(), log.String(), handler.ProcessState.ExitCode()
}

// roomInReply is how long a string may be if its mapper reply is one whole MiB.
const roomInReply = maxBytes - len(`{"input":"","processVersion":1}`)

var mapperCases = map[string]func() (any, error){
	"levels-64":     func() (any, error) { return levels(maxNesting), nil },
	"levels-65":     func() (any, error) { return levels(maxNesting + 1), nil },
	"bytes-max":     func() (any, error) { return strings.Repeat("x", roomInReply), nil },
	"bytes-over":    func() (any, error) { return strings.Repeat("x", roomInReply+1), nil },
	"integer-max":   func() (any, error) { return int64(maxInteger), nil },
	"integer-over":  func() (any, error) { return int64(maxInteger + 1), nil },
	"negative-zero": func() (any, error) { return math.Copysign(0, -1), nil },
	"nan":           func() (any, error) { return math.NaN(), nil },
	"not-utf8":      func() (any, error) { return "\xff", nil },
	"refuse":        func() (any, error) { return nil, errors.New("no") },
	"panic":         func() (any, error) { panic("secret") },
	"goexit": func() (any, error) {
		runtime.Goexit()
		return nil, nil
	},
	"goroutine": func() (any, error) {
		go panic("in the author's goroutine")
		select {}
	},
	"fatal": func() (any, error) {
		new(sync.Mutex).Unlock()
		return nil, nil
	},
	"print": func() (any, error) {
		fmt.Println("stray")
		return 1, nil
	},
}

func TestMapper(t *testing.T) {
	deepest := strings.Repeat("[", maxNesting) + "null" + strings.Repeat("]", maxNesting)
	for name, want := range map[string]struct {
		status int
		input  string
	}{
		"levels-64": {0, deepest}, "levels-65": {statusRefused, ""},
		"bytes-max":   {0, `"` + strings.Repeat("x", roomInReply) + `"`},
		"bytes-over":  {statusRefused, ""},
		"integer-max": {0, "9007199254740991"}, "integer-over": {statusRefused, ""},
		"negative-zero": {statusRefused, ""}, "nan": {statusRefused, ""},
		"not-utf8": {statusRefused, ""}, "refuse": {statusRefused, ""},
		// An abort has no exit status.
		"panic": {statusCrash, ""}, "goexit": {statusCrash, ""}, "goroutine": {-1, ""}, "fatal": {-1, ""},
		// The one crash that looks like a refusal.
		"init":  {2, ""},
		"print": {0, "1"},
	} {
		t.Run(name, func(t *testing.T) {
			stdout, stderr, status := answer(t, "mapper", nil, name)
			var reply []byte
			if want.input != "" {
				body := `{"input":` + want.input + `,"processVersion":1}`
				reply = append([]byte{0, byte(len(body) >> 16), byte(len(body) >> 8), byte(len(body))}, body...)
			}
			if status != want.status || !bytes.Equal(stdout, reply) {
				t.Errorf("status %d with %.200q, want %d with %.200q", status, stdout, want.status, reply)
			}
			if (stderr == "") != (want.input != "" && name != "print") {
				t.Errorf("stderr has %.200q", stderr)
			}
			if name == "panic" && (strings.Contains(stderr, "secret") || !strings.Contains(stderr, "handler_test.go")) {
				t.Errorf("expected only the stack on stderr, got %s", stderr)
			}
		})
	}
}

// odd has activities that are careless with their process.
var odd = map[string]Activity{
	"stray": act(func(context.Context, *Call) (any, error) {
		fmt.Println("stray")
		child := exec.Command("/bin/echo", "stray")
		child.Stdout = os.Stdout
		if err := child.Run(); err != nil {
			return nil, err
		}
		rest, err := io.ReadAll(os.Stdin)
		return len(rest), err
	}),
	"child": act(func(context.Context, *Call) (any, error) {
		return nil, exec.Command("/bin/sleep", "20").Start()
	}),
	"panic": act(func(context.Context, *Call) (any, error) { panic("secret") }),
	"fatal": act(func(context.Context, *Call) (any, error) {
		new(sync.Mutex).Unlock()
		return nil, nil
	}),
	"goroutine": act(func(context.Context, *Call) (any, error) {
		go panic("in the author's goroutine")
		select {}
	}),
}

func TestActivityProcess(t *testing.T) {
	for name, want := range map[string]struct {
		status int
		frames string
	}{
		"stray": {0, "completed 1 0"}, "child": {0, "completed 1 null"},
		"panic": {0, "protocol-failed 1"}, "goroutine": {2, ""}, "fatal": {2, ""},
	} {
		t.Run(name, func(t *testing.T) {
			stdout, stderr, status := answer(t, "activity", startFrame(name, nil, time.Time{}, nil))
			var frames []string
			for rest := bytes.NewReader(stdout); rest.Len() > 0; {
				found, err := next(rest)
				if err != nil {
					t.Fatalf("%v in %q", err, stdout)
				}
				frames = append(frames, found.String())
			}
			if got := strings.Join(frames, ", "); status != want.status || got != want.frames {
				t.Errorf("status %d with %q, want %d with %q", status, got, want.status, want.frames)
			}
			if name == "panic" && (strings.Contains(stderr, "secret") || !strings.Contains(stderr, "handler_test.go")) {
				t.Errorf("expected only the stack on stderr, got %s", stderr)
			}
		})
	}
}

func TestRoles(t *testing.T) {
	start := startFrame("child", nil, time.Time{}, nil)
	for name, test := range map[string]struct {
		role   string
		args   []string
		status int
	}{
		"cli": {"cli", []string{"a", "b"}, 2}, "unknown": {"worker", nil, statusInvalid},
		"activity-arguments": {"activity", []string{"extra"}, statusInvalid},
		"activity-init":      {"activity", []string{"init"}, 2},
	} {
		t.Run(name, func(t *testing.T) {
			if stdout, _, status := answer(t, test.role, start, test.args...); status != test.status || len(stdout) > 0 {
				t.Errorf("status %d with %q, want %d", status, stdout, test.status)
			}
		})
	}
}
