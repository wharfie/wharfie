package wharfie

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"runtime"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

const page = 4096

var (
	digest = strings.Repeat("a", hashLength)
	ids    = map[string]string{
		"revisionId": "wrv1_" + digest, "runId": "wfr_" + digest, "invocationId": "wfi_" + digest,
		"attemptId": "wla_" + digest,
	}
)

// startFrame asks for the activity. A zero deadline means none.
func startFrame(activity string, input any, deadline time.Time, changes map[string]any) []byte {
	fields := map[string]any{
		"protocol": "wharfie.activity", "protocolVersion": 1, "type": "start", "activityId": activity,
		"fencingToken": "fence", "input": input, "caller": map[string]any{"metadata": map[string]any{}},
	}
	for key, id := range ids {
		fields[key] = id
	}
	if !deadline.IsZero() {
		fields["deadlineUnixMs"] = deadline.UnixMilli()
	}
	maps.Copy(fields, changes)
	return plainFrame(fields)
}

func cancelFrame(changes map[string]any) []byte {
	fields := map[string]any{
		"protocol": "wharfie.activity", "protocolVersion": 1, "type": "cancel",
		"attemptId": ids["attemptId"],
		"reason":    map[string]any{"code": "stop", "name": "Stop", "message": "", "details": map[string]any{}},
	}
	maps.Copy(fields, changes)
	return plainFrame(fields)
}

// plainFrame doesn't use the SDK's encoder.
func plainFrame(fields map[string]any) []byte {
	body, err := json.Marshal(fields)
	if err != nil {
		panic(err)
	}
	return append(binary.BigEndian.AppendUint32(nil, uint32(len(body))), body...)
}

type record struct {
	Protocol string          `json:"protocol"`
	Version  int             `json:"protocolVersion"`
	Attempt  string          `json:"attemptId"`
	Type     string          `json:"type"`
	Sequence int             `json:"sequence"`
	Message  string          `json:"message"`
	Result   json.RawMessage `json:"result"`
	Error    struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

// next reads one frame.
func next(r io.Reader) (record, error) {
	header := make([]byte, 4)
	if _, err := io.ReadFull(r, header); err != nil {
		return record{}, err
	}
	body := make([]byte, binary.BigEndian.Uint32(header))
	if _, err := io.ReadFull(r, body); err != nil {
		return record{}, fmt.Errorf("a partial frame: %w", err)
	}
	var found record
	err := json.Unmarshal(body, &found)
	if err == nil && (found.Protocol != "wharfie.activity" || found.Version != 1 ||
		found.Attempt != ids["attemptId"]) {
		err = fmt.Errorf("a foreign frame: %s", body)
	}
	return found, err
}

// String shortens a frame to its type, sequence and text.
func (r record) String() string {
	text := r.Message + string(r.Result)
	if r.Type == "failed" {
		text = r.Error.Code
	}
	return strings.TrimSpace(fmt.Sprintf("%s %d %s", r.Type, r.Sequence, text))
}

// A host is the other end of the pipes of one attempt, which runs in this process.
type host struct {
	t              *testing.T
	stdin, stdout  *os.File
	input, output  *os.File // the SDK's ends
	filler, status int
	done           chan struct{}
}

func newHost(t *testing.T) *host {
	h := &host{t: t, done: make(chan struct{})}
	h.input, h.stdin = pipes(t)
	h.stdout, h.output = pipes(t)
	// A test that waits for a missing frame must fail, not hang.
	if err := h.stdout.SetReadDeadline(time.Now().Add(20 * time.Second)); err != nil {
		t.Fatal(err)
	}
	for _, own := range []**os.File{&h.input, &h.output} {
		// Like pipe, leave the SDK's ends non-blocking.
		fd, err := syscall.Dup(int((*own).Fd()))
		if err == nil {
			syscall.CloseOnExec(fd)
			err = errors.Join((*own).Close(), syscall.SetNonblock(fd, true))
		}
		if err != nil {
			t.Fatal(err)
		}
		*own = os.NewFile(uintptr(fd), "sdk")
	}
	return h
}

func pipes(t *testing.T) (read, write *os.File) {
	read, write, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = errors.Join(read.Close(), write.Close()) })
	return read, write
}

func connection(t *testing.T, file *os.File) syscall.RawConn {
	conn, err := file.SyscallConn()
	if err != nil {
		t.Fatal(err)
	}
	return conn
}

// fill leaves no room in stdout.
func (h *host) fill() {
	err := connection(h.t, h.output).Control(func(fd uintptr) {
		for {
			n, err := syscall.Write(int(fd), make([]byte, page))
			if err == syscall.EAGAIN {
				return
			}
			if err != nil && err != syscall.EINTR {
				h.t.Fatal(err)
			}
			h.filler += max(n, 0)
		}
	})
	if err != nil || h.filler < 2*page {
		h.t.Fatal(h.filler, err)
	}
}

// drain takes some of what fill wrote.
func (h *host) drain(size int) {
	if _, err := io.ReadFull(h.stdout, make([]byte, size)); err != nil {
		h.t.Fatal(err)
	}
	h.filler -= size
}

func (h *host) send(data []byte) {
	if _, err := h.stdin.Write(data); err != nil {
		h.t.Fatal(err)
	}
}

// begin asks for one call to the activity.
func (h *host) begin(activity Activity, deadline time.Time) {
	h.serve(activity)
	h.send(startFrame("act", nil, deadline, nil))
}

func (h *host) serve(activity Activity) {
	input, output := connection(h.t, h.input), connection(h.t, h.output)
	go func() {
		defer close(h.done)
		h.status = serve(input, output, map[string]Activity{"act": activity})
		_ = errors.Join(h.input.Close(), h.output.Close())
	}()
}

func (h *host) next() string {
	found, err := next(h.stdout)
	if err != nil {
		h.t.Fatal(err)
	}
	return found.String()
}

// waitBlocked returns once the SDK is asleep until stdout has room.
func (h *host) waitBlocked() {
	for range 1000 {
		stacks := make([]byte, 1<<20)
		for stack := range bytes.SplitSeq(stacks[:runtime.Stack(stacks, true)], []byte("\n\n")) {
			if bytes.Contains(stack, []byte("[IO wait")) && bytes.Contains(stack, []byte("go.send(")) {
				return
			}
		}
		time.Sleep(5 * time.Millisecond)
	}
	h.t.Fatal("the SDK never waited for room")
}

// finish drains stdout and compares the remaining frames.
func (h *host) finish(want ...string) {
	h.t.Helper()
	h.drain(h.filler)
	var got []string
	for {
		found, err := next(h.stdout)
		if err == io.EOF {
			break
		}
		if err != nil {
			h.t.Fatal(err)
		}
		got = append(got, found.String())
	}
	<-h.done
	if h.status != 0 || !slices.Equal(got, want) {
		h.t.Errorf("status %d, got %.300q, want %.300q", h.status, got, want)
	}
}

// act wraps an activity that ignores its input.
func act(run func(ctx context.Context, call *Call) (any, error)) Activity {
	return Typed(func(ctx context.Context, call *Call, _ any) (any, error) { return run(ctx, call) })
}

func sleepUntil(deadline time.Time) {
	for time.Now().UnixMilli() < deadline.UnixMilli() {
		time.Sleep(time.Millisecond)
	}
}

func soon() time.Time { return time.Now().Add(2 * time.Second) }

// Nothing has reached the host yet, so a cancel or the deadline still decides.
func TestBlockedAtZeroBytes(t *testing.T) {
	half := cancelFrame(nil)[:20]
	invalid := []byte{0, 0, 0, 0}
	for _, test := range []struct {
		name    string
		logs    bool
		expires bool
		later   []byte
		want    []string
		logged  error
	}{
		{name: "result", want: []string{`completed 1 "x"`}},
		{name: "result-cancel", later: cancelFrame(nil), want: []string{"cancelled 1"}},
		{name: "result-deadline", expires: true, want: []string{"deadline-exceeded 1"}},
		{name: "result-half-cancel", later: half, want: []string{"protocol-failed 1"}},
		{name: "result-late-cancel", expires: true, later: cancelFrame(nil), want: []string{"cancelled 1"}},
		{name: "log", logs: true, want: []string{"log 1 entry", `completed 2 "x"`}},
		{name: "log-cancel", logs: true, later: cancelFrame(nil), want: []string{"log 1 entry", "cancelled 2"}},
		{
			name: "log-deadline", logs: true, expires: true, want: []string{"deadline-exceeded 1"},
			logged: context.DeadlineExceeded,
		},
		{
			name: "log-invalid", logs: true, later: invalid, want: []string{"protocol-failed 1"},
			logged: ErrProtocol,
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			h := newHost(t)
			h.fill()
			var logged error
			var deadline time.Time
			if test.expires {
				deadline = soon()
			}
			h.begin(act(func(_ context.Context, call *Call) (any, error) {
				if test.logs {
					logged = call.Log(Info, "entry", nil)
				}
				return "x", nil
			}), deadline)
			h.waitBlocked()
			if test.expires {
				if !time.Now().Before(deadline) {
					t.Fatal("the runner was too slow: the deadline passed before the SDK was blocked")
				}
				sleepUntil(deadline)
			}
			h.send(test.later)
			h.finish(test.want...)
			if logged != test.logged {
				t.Errorf("Log returned %v, want %v", logged, test.logged)
			}
		})
	}
}

// One page of the frame is out, so the rest must follow.
func TestBlockedAfterTheFirstByte(t *testing.T) {
	text := strings.Repeat("x", 3*page)
	t.Run("result", func(t *testing.T) {
		h := newHost(t)
		h.fill()
		h.drain(page)
		h.begin(act(func(context.Context, *Call) (any, error) { return text, nil }), time.Time{})
		h.waitBlocked()
		h.send(cancelFrame(nil))
		h.finish(`completed 1 "` + text + `"`)
	})
	t.Run("log", func(t *testing.T) {
		h := newHost(t)
		h.fill()
		h.drain(page)
		deadline := soon()
		h.begin(act(func(_ context.Context, call *Call) (any, error) {
			return nil, call.Log(Info, text, nil)
		}), deadline)
		h.waitBlocked()
		if !time.Now().Before(deadline) {
			t.Fatal("the runner was too slow: the deadline passed before the SDK was blocked")
		}
		sleepUntil(deadline)
		h.finish("log 1 "+text, "deadline-exceeded 2")
	})
}

// retry logs until done says so, for at most five seconds.
func retry(call *Call, message string, done func(error) bool) error {
	for range 500 {
		if err := call.Log(Info, message, nil); done(err) {
			return err
		}
		time.Sleep(10 * time.Millisecond)
	}
	return errors.New("gave up")
}

func TestInterruptions(t *testing.T) {
	t.Run("deadline", func(t *testing.T) {
		h := newHost(t)
		deadline := soon()
		entered := false
		h.begin(act(func(ctx context.Context, call *Call) (any, error) {
			entered = true
			<-ctx.Done()
			if ctx.Err() != context.DeadlineExceeded || context.Cause(ctx) != context.DeadlineExceeded {
				t.Errorf("stopped by %v, %v", ctx.Err(), context.Cause(ctx))
			}
			sleepUntil(deadline)
			if err := call.Log(Info, "late", nil); err != context.DeadlineExceeded {
				t.Errorf("Log returned %v", err)
			}
			return "x", nil
		}), deadline)
		h.finish("deadline-exceeded 1")
		if !entered {
			t.Error("the activity never started")
		}
	})
	t.Run("cancel", func(t *testing.T) {
		h := newHost(t)
		h.begin(act(func(ctx context.Context, call *Call) (any, error) {
			_ = call.Log(Info, "ready", nil)
			<-ctx.Done()
			if context.Cause(ctx) != ErrCancelled {
				t.Errorf("stopped by %v", context.Cause(ctx))
			}
			return nil, call.Log(Info, "cleanup", nil)
		}), time.Time{})
		if got := h.next(); got != "log 1 ready" {
			t.Errorf("got %s", got)
		}
		h.send(cancelFrame(nil))
		h.finish("log 2 cleanup", "cancelled 3")
	})
	// The host accepted this cancel in time, but it arrives after the activity saw the deadline.
	t.Run("late-cancel", func(t *testing.T) {
		h := newHost(t)
		expired := make(chan struct{})
		h.begin(act(func(ctx context.Context, call *Call) (any, error) {
			<-ctx.Done()
			close(expired)
			return nil, retry(call, "cleanup", func(err error) bool { return err == nil })
		}), soon())
		<-expired
		h.send(cancelFrame(nil))
		h.finish("log 1 cleanup", "cancelled 2")
	})
	t.Run("extra-after-cancel", func(t *testing.T) {
		h := newHost(t)
		extra := make(chan struct{})
		h.begin(act(func(ctx context.Context, call *Call) (any, error) {
			_ = call.Log(Info, "ready", nil)
			<-ctx.Done()
			_ = call.Log(Info, "cleanup", nil)
			<-extra
			return "x", nil
		}), time.Time{})
		for _, want := range []string{"log 1 ready", "log 2 cleanup"} {
			if got := h.next(); got != want {
				t.Errorf("got %s, want %s", got, want)
			}
			if want == "log 1 ready" {
				h.send(cancelFrame(nil))
			}
		}
		h.send([]byte{0})
		close(extra)
		h.finish("protocol-failed 3")
	})
	// The context's timer and the wall clock can disagree. Only the latter may decide.
	t.Run("slow-clock", func(t *testing.T) {
		const lag = 200 * time.Millisecond
		now = func() time.Time { return time.Now().Add(-lag) }
		defer func() { now = time.Now }()
		deadline := soon()
		h := newHost(t)
		h.begin(act(func(ctx context.Context, _ *Call) (any, error) {
			<-ctx.Done()
			return "x", nil
		}), deadline)
		h.finish("deadline-exceeded 1")
		if now().UnixMilli() < deadline.UnixMilli() {
			t.Error("deadline-exceeded was early")
		}
	})
}

func TestStragglerCannotWriteAfterTheTerminal(t *testing.T) {
	h := newHost(t)
	var stray sync.WaitGroup
	last := errors.New("never logged")
	h.begin(act(func(_ context.Context, call *Call) (any, error) {
		stray.Go(func() {
			last = retry(call, "stray", func(err error) bool { return err == errEnded })
		})
		return "x", nil
	}), time.Time{})
	var got []record
	for {
		found, err := next(h.stdout)
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		got = append(got, found)
	}
	<-h.done
	stray.Wait()
	if last != errEnded {
		t.Errorf("the last Log returned %v", last)
	}
	for i, found := range got {
		if terminal := found.Type == "completed"; terminal != (i == len(got)-1) || found.Sequence != i+1 {
			t.Errorf("frame %d is %s", i, found)
		}
	}
}

func TestOutcomes(t *testing.T) {
	fails := func(err error) Activity {
		return act(func(context.Context, *Call) (any, error) { return nil, err })
	}
	returns := func(value any) Activity {
		return act(func(context.Context, *Call) (any, error) { return value, nil })
	}
	type point struct {
		X int `json:"x"`
	}
	for name, test := range map[string]struct {
		activity Activity
		want     string
	}{
		"missing": {Activity{}, "protocol-failed 1"},
		"panic":   {act(func(context.Context, *Call) (any, error) { panic("secret") }), "protocol-failed 1"},
		"goexit": {act(func(context.Context, *Call) (any, error) {
			runtime.Goexit()
			return nil, nil
		}), "protocol-failed 1"},
		"error":     {fails(errors.New("secret")), "failed 1 activity-failed"},
		"failure":   {fails(fmt.Errorf("wrapped: %w", &Failure{Code: "no-luck"})), "failed 1 no-luck"},
		"bad-code":  {fails(&Failure{Code: "No luck"}), "protocol-failed 1"},
		"long-name": {fails(&Failure{Code: "x", Name: strings.Repeat("x", 513)}), "protocol-failed 1"},
		"deep-details": {
			fails(&Failure{Code: "x", Details: map[string]any{"x": levels(maxNesting)}}), "protocol-failed 1",
		},
		"not-utf8": {returns("\xff"), "protocol-failed 1"},
		"levels":   {returns(levels(maxNesting + 1)), "protocol-failed 1"},
		"input": {Typed(func(context.Context, *Call, point) (any, error) {
			t.Error("entered with an invalid input")
			return nil, nil
		}), "failed 1 invalid-input"},
	} {
		t.Run(name, func(t *testing.T) {
			h := newHost(t)
			h.begin(test.activity, time.Time{})
			h.finish(test.want)
		})
	}
	t.Run("private-error", func(t *testing.T) {
		h := newHost(t)
		h.begin(fails(errors.New("secret")), time.Time{})
		if found, err := next(h.stdout); err != nil || found.Error.Message != "The activity returned an error." {
			t.Errorf("sent %q, %v", found.Error.Message, err)
		}
		h.finish()
	})
	t.Run("panic-in-cleanup", func(t *testing.T) {
		h := newHost(t)
		entered := make(chan struct{})
		h.begin(act(func(ctx context.Context, _ *Call) (any, error) {
			close(entered)
			<-ctx.Done()
			panic("cleanup")
		}), time.Time{})
		<-entered
		h.send(cancelFrame(nil))
		h.finish("protocol-failed 1")
	})
}

// logSize is how long a message may be if its log's body is one whole MiB.
func logSize(sequence int) int {
	empty := plainFrame(map[string]any{
		"protocol": "wharfie.activity", "protocolVersion": 1, "type": "log", "level": "info",
		"message": "", "fields": map[string]any{}, "attemptId": ids["attemptId"], "sequence": sequence,
	})
	return maxBytes - (len(empty) - 4)
}

func TestLimits(t *testing.T) {
	expect := func(t *testing.T, err error, valid bool) {
		t.Helper()
		if (err == nil) != valid {
			t.Errorf("Log returned %v", err)
		}
	}
	// A refused log takes no sequence, so the next frame follows the last one that was sent.
	t.Run("log-count", func(t *testing.T) {
		h := newHost(t)
		h.begin(act(func(_ context.Context, call *Call) (any, error) {
			for i := range maxLogs + 1 {
				expect(t, call.Log(Info, "", nil), i < maxLogs)
			}
			return 1, nil
		}), time.Time{})
		for i := range maxLogs {
			if got := h.next(); got != fmt.Sprintf("log %d", i+1) {
				t.Errorf("got %s", got)
			}
		}
		h.finish("completed 257 1")
	})
	t.Run("log-total", func(t *testing.T) {
		h := newHost(t)
		text := strings.Repeat("x", logSize(1))
		h.begin(act(func(_ context.Context, call *Call) (any, error) {
			for range maxLogBytes / maxBytes {
				expect(t, call.Log(Info, text, nil), true)
			}
			expect(t, call.Log(Info, "", nil), false)
			return 1, nil
		}), time.Time{})
		for range maxLogBytes / maxBytes {
			h.next()
		}
		h.finish("completed 9 1")
	})
	t.Run("log-size", func(t *testing.T) {
		h := newHost(t)
		h.begin(act(func(_ context.Context, call *Call) (any, error) {
			expect(t, call.Log(Info, strings.Repeat("x", logSize(1)+1), nil), false)
			return 1, nil
		}), time.Time{})
		h.finish("completed 1 1")
	})
	t.Run("log-shape", func(t *testing.T) {
		h := newHost(t)
		h.begin(act(func(_ context.Context, call *Call) (any, error) {
			expect(t, call.Log(Info, "\xff", nil), false)
			expect(t, call.Log(Level("loud"), "", nil), false)
			expect(t, call.Log(Info, "", []int{1}), false)
			expect(t, call.Log(Info, "", map[string]any{"x": levels(maxNesting)}), false)
			expect(t, call.Log(Info, "deepest", map[string]any{"x": levels(maxNesting - 1)}), true)
			return 1, nil
		}), time.Time{})
		h.finish("log 1 deepest", "completed 2 1")
	})
	t.Run("result-size", func(t *testing.T) {
		empty := plainFrame(map[string]any{
			"protocol": "wharfie.activity", "protocolVersion": 1, "type": "completed", "result": "",
			"attemptId": ids["attemptId"], "sequence": 1,
		})
		room := maxBytes - (len(empty) - 4)
		for size, want := range map[int]string{
			room: `completed 1 "` + strings.Repeat("x", room) + `"`, room + 1: "protocol-failed 1",
		} {
			h := newHost(t)
			h.begin(act(func(context.Context, *Call) (any, error) {
				return strings.Repeat("x", size), nil
			}), time.Time{})
			h.finish(want)
		}
	})
}

func TestStartRefuses(t *testing.T) {
	refuses := func(name string, start []byte) {
		t.Run(name, func(t *testing.T) {
			h := newHost(t)
			h.serve(act(func(context.Context, *Call) (any, error) { return nil, nil }))
			h.send(start)
			sent, err := io.ReadAll(h.stdout)
			if err != nil || len(sent) > 0 {
				t.Fatalf("got %q, %v", sent, err)
			}
			if <-h.done; h.status != statusInvalid {
				t.Errorf("status %d", h.status)
			}
		})
	}
	for key, id := range ids {
		for name, bad := range map[string]string{
			"prefix": "x" + id[1:], "bare": digest, "short": id[:len(id)-1], "long": id + "a",
			"alphabet": id[:len(id)-1] + "+",
		} {
			refuses(key+"-"+name, startFrame("act", nil, time.Time{}, map[string]any{key: bad}))
		}
	}
	for name, changes := range map[string]map[string]any{
		"protocol":     {"protocol": "wharfie"},
		"version":      {"protocolVersion": 2},
		"type":         {"type": "cancel"},
		"extra":        {"extra": 1},
		"activity":     {"activityId": "Act"},
		"fence-empty":  {"fencingToken": ""},
		"fence-long":   {"fencingToken": strings.Repeat("x", 513)},
		"caller":       {"caller": map[string]any{"metadata": map[string]any{"x": 1}}},
		"input-levels": {"input": levels(maxNesting + 1)},
		"deadline":     {"deadlineUnixMs": 1.5},
	} {
		refuses(name, startFrame("act", nil, time.Time{}, changes))
	}
	// The body never follows.
	refuses("length", []byte{0, 0x10, 0, 1})
}

// The host's next frame is already here, so the activity must not start.
func TestDecidedBeforeTheActivity(t *testing.T) {
	late := time.Now().Add(-time.Second)
	because := func(name string, message, detail any) []byte {
		return cancelFrame(map[string]any{"reason": map[string]any{
			"code": "stop", "name": name, "message": message, "details": map[string]any{"x": detail},
		}})
	}
	for name, test := range map[string]struct {
		deadline time.Time
		later    []byte
		want     string
	}{
		"cancel":         {time.Time{}, cancelFrame(nil), "cancelled 1"},
		"expired":        {late, nil, "deadline-exceeded 1"},
		"expired-cancel": {late, cancelFrame(nil), "cancelled 1"},
		"garbage":        {time.Time{}, []byte{0, 0, 0, 1, '{'}, "protocol-failed 1"},
		"length":         {time.Time{}, []byte{0, 0x10, 0, 1}, "protocol-failed 1"},
		"twice":          {time.Time{}, append(cancelFrame(nil), cancelFrame(nil)...), "protocol-failed 1"},
		"foreign":        {time.Time{}, cancelFrame(map[string]any{"attemptId": "wla_" + strings.Repeat("b", hashLength)}), "protocol-failed 1"},
		"extra":          {time.Time{}, cancelFrame(map[string]any{"extra": 1}), "protocol-failed 1"},
		"version":        {time.Time{}, cancelFrame(map[string]any{"protocolVersion": 2}), "protocol-failed 1"},
		"reason":         {time.Time{}, cancelFrame(map[string]any{"reason": nil}), "protocol-failed 1"},
		"reason-name":    {time.Time{}, because("", "", nil), "protocol-failed 1"},
		"reason-message": {time.Time{}, because("Stop", 1, nil), "protocol-failed 1"},
		"reason-levels":  {time.Time{}, because("Stop", "", levels(maxNesting)), "protocol-failed 1"},
	} {
		t.Run(name, func(t *testing.T) {
			h := newHost(t)
			h.serve(act(func(context.Context, *Call) (any, error) {
				t.Error("the activity started")
				return nil, nil
			}))
			h.send(append(startFrame("act", nil, test.deadline, nil), test.later...))
			h.finish(test.want)
		})
	}
}

// A host that floods stdin can't fill the memory.
func TestPullIsBounded(t *testing.T) {
	flood, err := os.CreateTemp(t.TempDir(), "")
	if err != nil {
		t.Fatal(err)
	}
	defer flood.Close()
	if err := flood.Truncate(4 * maxBytes); err != nil {
		t.Fatal(err)
	}
	a := attempt{}
	if a.pull(flood.Fd()); len(a.inbox) <= maxBytes || len(a.inbox) > 2*maxBytes {
		t.Errorf("took %d bytes", len(a.inbox))
	}
}

func TestHostIsGone(t *testing.T) {
	h := newHost(t)
	if err := h.stdout.Close(); err != nil {
		t.Fatal(err)
	}
	h.begin(act(func(_ context.Context, call *Call) (any, error) {
		if err := call.Log(Info, "entry", nil); err == nil {
			t.Error("logged to nobody")
		}
		return "x", nil
	}), time.Time{})
	if <-h.done; h.status != statusCrash {
		t.Errorf("status %d", h.status)
	}
}

func TestLogWithoutAHost(t *testing.T) {
	call := &Call{}
	if err := call.Log(Info, "entry", map[string]int{"n": 1}); err != nil {
		t.Error(err)
	}
	if err := call.Log(Info, "entry", 1); err == nil {
		t.Error("logged fields that aren't an object")
	}
}

func TestCallHasTheHostsIDs(t *testing.T) {
	h := newHost(t)
	want := Call{
		Activity: "act", RevisionID: "wrv1_" + strings.Repeat("b", hashLength),
		RunID: "wfr_" + strings.Repeat("c", hashLength), InvocationID: "wfi_" + strings.Repeat("d", hashLength),
		AttemptID: ids["attemptId"],
	}
	var got Call
	h.serve(act(func(_ context.Context, call *Call) (any, error) {
		got = *call
		return nil, nil
	}))
	h.send(startFrame("act", nil, time.Time{}, map[string]any{
		"revisionId": want.RevisionID, "runId": want.RunID, "invocationId": want.InvocationID,
	}))
	h.finish("completed 1 null")
	if got.attempt = nil; got != want {
		t.Errorf("got %+v, want %+v", got, want)
	}
}
