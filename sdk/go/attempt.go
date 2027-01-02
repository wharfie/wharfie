package wharfie

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"maps"
	"os"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

const (
	maxLogs     = 256
	maxLogBytes = 8 << 20
	// The shape that base64url gives a SHA-256.
	hashLength   = 43
	hashAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
)

var (
	// ErrCancelled is the [context.Cause] of an activity's context after the host cancels. Only then
	// is there time to clean up and to log that.
	ErrCancelled = errors.New("the host cancelled this attempt")
	// ErrProtocol is the cause after the host sends something invalid.
	ErrProtocol = errors.New("the host broke the activity protocol")
	errEnded    = errors.New("this attempt has ended")
)

// Level is the severity of a log.
type Level string

// The levels of a log.
const (
	Trace Level = "trace"
	Debug Level = "debug"
	Info  Level = "info"
	Warn  Level = "warn"
	Error Level = "error"
)

// A Call says which call an activity answers.
type Call struct {
	Activity string
	// These three are the same for every attempt at this call. An idempotency key needs all three.
	RevisionID   string
	RunID        string
	InvocationID string
	// New for every attempt.
	AttemptID string

	attempt *attempt
}

// Log records one structured entry, and waits while the host isn't reading. fields must be an object
// with at most 64 levels, or nil. An entry that returns an error wasn't sent and counts for nothing.
//
// Log fails once the deadline has passed or the attempt has ended, if the entry isn't JSON of at most
// 1 MiB, and after 256 entries or 8 MiB. It still works after a cancellation. Any goroutine may
// call it. A Call that you make for a test has no host, so Log only checks the entry.
func (c *Call) Log(level Level, message string, fields any) error {
	tree, err := normalize(fields)
	if err != nil {
		return err
	}
	if tree == nil {
		tree = map[string]any{}
	}
	if _, object := tree.(map[string]any); !object || !within(tree, maxNesting) {
		return errors.New("log fields must be a JSON object with at most 64 levels")
	}
	switch level {
	case Trace, Debug, Info, Warn, Error:
	default:
		return fmt.Errorf("log level %q is unknown", level)
	}
	if !utf8.ValidString(message) {
		return errors.New("the log message isn't UTF-8")
	}
	if c.attempt == nil {
		return nil
	}
	return c.attempt.log(map[string]any{
		"type": "log", "level": string(level), "message": message, "fields": tree,
	})
}

// An attempt is the one exchange that an activity process has with its host.
type attempt struct {
	id       string
	deadline time.Time // zero if there is none
	ctx      context.Context
	stop     context.CancelCauseFunc

	// writing is held from choosing a frame's sequence until its last byte is out. Take it before
	// reading.
	writing  sync.Mutex
	output   syscall.RawConn
	sequence int
	logs     int
	logBytes int
	ended    bool

	reading   sync.Mutex
	input     syscall.RawConn
	inbox     []byte // what the host sent and nobody has interpreted yet
	eof       bool
	cancelled bool
	broken    bool
}

// serve reads one start, calls its activity at most once and writes one terminal. Without a valid
// start there is no attempt to answer for, so it writes nothing.
func serve(input, output syscall.RawConn, activities map[string]Activity) int {
	a := &attempt{input: input, output: output}
	call, value, err := a.start()
	if err != nil {
		fmt.Fprintln(os.Stderr, "wharfie:", err)
		return statusInvalid
	}
	a.ctx, a.stop = context.WithCancelCause(context.Background())
	defer a.stop(nil)
	if !a.deadline.IsZero() {
		ctx, release := context.WithDeadline(a.ctx, a.deadline)
		defer release()
		a.ctx = ctx
	}

	var outcome map[string]any
	crashed := false
	a.reading.Lock()
	a.look()
	ready := !a.broken && !a.cancelled && !a.expired()
	a.reading.Unlock()
	if run := activities[call.Activity].run; ready && run != nil {
		go a.watch()
		crashed = !guard(func() { outcome = settle(run(a.ctx, call, value)) })
	}
	if err := a.finish(outcome, crashed); err != nil {
		return crash(err)
	}
	return 0
}

// settle returns the terminal that an activity's result asks for, or nil if it can't be sent.
func settle(value any, err error) map[string]any {
	kind, key := "completed", "result"
	if err != nil {
		failure := &Failure{Code: "activity-failed", Message: "The activity returned an error."}
		if !errors.As(err, &failure) {
			fmt.Fprintln(os.Stderr, "wharfie: the activity failed:", err)
		}
		kind, key, value = "failed", "error", failure.record()
	}
	tree, err := normalize(value)
	switch {
	case err != nil:
	case kind == "failed" && !validError(tree):
		err = errors.New("its code, name or details break the contract")
	case kind == "completed" && !within(tree, maxNesting):
		err = errors.New("it has more than 64 levels")
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "wharfie: the activity's %s can't be sent: %v\n", key, err)
		return nil
	}
	return map[string]any{"type": kind, key: tree}
}

func (f *Failure) record() map[string]any {
	name, details := f.Name, f.Details
	if name == "" {
		name = "ActivityError"
	}
	if details == nil {
		details = map[string]any{}
	}
	return map[string]any{"code": f.Code, "name": name, "message": f.Message, "details": details}
}

// start waits for the first frame and reads it.
func (a *attempt) start() (*Call, any, error) {
	var request []byte
	var invalid error
	err := a.input.Read(func(fd uintptr) bool {
		a.pull(fd)
		request, invalid = frameBody(a.inbox)
		return request != nil || invalid != nil || a.eof
	})
	if err != nil {
		return nil, nil, err
	}
	if invalid != nil {
		return nil, nil, invalid
	}
	if request == nil {
		return nil, nil, errors.New("the host closed stdin before a whole start")
	}
	tree, err := decode(request)
	if err != nil {
		return nil, nil, err
	}
	a.inbox = bytes.Clone(a.inbox[4+len(request):])
	return a.accept(tree)
}

func (a *attempt) accept(tree any) (*Call, any, error) {
	invalid := errors.New("the host sent an invalid start")
	fields, _ := tree.(map[string]any)
	keys := []string{
		"protocol", "protocolVersion", "type", "attemptId", "revisionId", "activityId", "runId",
		"invocationId", "fencingToken", "input", "caller",
	}
	if due, timed := fields["deadlineUnixMs"]; timed {
		if !positive(due) {
			return nil, nil, invalid
		}
		keys = append(keys, "deadlineUnixMs")
		a.deadline = time.UnixMilli(int64(due.(float64)))
	}
	// The fence is the host's secret. Check it, and keep it from the author.
	fence, _ := fields["fencingToken"].(string)
	activity, _ := fields["activityId"].(string)
	call := &Call{Activity: activity, attempt: a}
	ids := hash(fields["revisionId"], "wrv1_", &call.RevisionID) &&
		hash(fields["runId"], "wfr_", &call.RunID) &&
		hash(fields["invocationId"], "wfi_", &call.InvocationID) &&
		hash(fields["attemptId"], "wla_", &call.AttemptID)
	if !closed(tree, keys) || !envelope(fields, "start") || !ids || !validID(activity) ||
		len(fence) < 1 || len(fence) > 512 || !within(fields["input"], maxNesting) ||
		string(canonical(nil, fields["caller"])) != `{"metadata":{}}` {
		return nil, nil, invalid
	}
	a.id = call.AttemptID
	return call, fields["input"], nil
}

// pull takes what the host has sent so far, without waiting. A host may send only one more frame, so
// it leaves anything far beyond that in the pipe.
func (a *attempt) pull(fd uintptr) {
	chunk := make([]byte, 64<<10)
	for !a.eof && len(a.inbox) <= 4+maxBytes {
		n, err := syscall.Read(int(fd), chunk)
		switch {
		case err == syscall.EINTR:
		case err == syscall.EAGAIN:
			return
		case err != nil || n == 0:
			a.eof = true
		default:
			a.inbox = append(a.inbox, chunk[:n]...)
		}
	}
}

// look takes in everything that the host has sent by now. Hold reading.
func (a *attempt) look() {
	_ = a.input.Control(a.pull)
	a.control()
}

// watch keeps taking host bytes, so that the host can't block behind a handler that is busy or
// blocked itself.
func (a *attempt) watch() {
	_ = a.input.Read(func(fd uintptr) bool {
		a.reading.Lock()
		defer a.reading.Unlock()
		a.pull(fd)
		a.control()
		return a.eof || a.broken
	})
}

// control interprets the inbox. After the start a host may send one matching cancel and nothing else.
// It sends one only if it accepted it before the deadline, so a cancel counts even if it arrives
// later. End of input alone means nothing.
func (a *attempt) control() {
	if a.broken || len(a.inbox) == 0 {
		return
	}
	request, err := frameBody(a.inbox)
	if err == nil && request == nil && !a.eof && !a.cancelled {
		return
	}
	if err == nil && request != nil && !a.cancelled && len(a.inbox) == 4+len(request) && a.isCancel(request) {
		a.cancelled = true
		a.stop(ErrCancelled)
	} else {
		a.broken = true
		a.stop(ErrProtocol)
	}
	a.inbox = nil
}

func (a *attempt) isCancel(request []byte) bool {
	tree, err := decode(request)
	fields, _ := tree.(map[string]any)
	return err == nil &&
		closed(tree, []string{"protocol", "protocolVersion", "type", "attemptId", "reason"}) &&
		envelope(fields, "cancel") && fields["attemptId"] == a.id && validError(fields["reason"])
}

func (a *attempt) expired() bool {
	return !a.deadline.IsZero() && !now().Before(a.deadline)
}

// log sends one entry unless the attempt is interrupted before its first byte is out.
func (a *attempt) log(entry map[string]any) error {
	a.writing.Lock()
	defer a.writing.Unlock()
	if a.ended {
		return errEnded
	}
	frame := a.encode(entry)
	if frame == nil {
		return errors.New("the log exceeds 1 MiB")
	}
	size := len(frame) - 4
	if a.logs == maxLogs || a.logBytes+size > maxLogBytes {
		return errors.New("the attempt has reached its log limit")
	}
	var stopped error
	sent, err := send(a.output, func() []byte {
		a.reading.Lock()
		defer a.reading.Unlock()
		a.look()
		switch {
		case a.broken:
			stopped = ErrProtocol
		case !a.cancelled && a.expired():
			stopped = context.DeadlineExceeded
		default:
			return frame
		}
		return nil
	})
	if err != nil {
		a.ended = true // part of a frame may be out, and nothing can follow that
		return err
	}
	if sent > 0 {
		a.sequence++
		a.logs++
		a.logBytes += size
	}
	return stopped
}

// finish sends the one terminal. The host and the clock can overrule the outcome until its first byte
// is out.
func (a *attempt) finish(outcome map[string]any, crashed bool) error {
	// A context's timer can run ahead of the wall clock, and no deadline-exceeded may be early.
	if errors.Is(a.ctx.Err(), context.DeadlineExceeded) {
		for !a.expired() {
			time.Sleep(a.deadline.Sub(now()))
		}
	}
	a.writing.Lock()
	defer a.writing.Unlock()
	if a.ended {
		return errors.New("a log wasn't delivered")
	}
	a.ended = true
	var reply []byte
	if outcome != nil {
		reply = a.encode(outcome)
	}
	_, err := send(a.output, func() []byte {
		a.reading.Lock()
		defer a.reading.Unlock()
		a.look()
		switch {
		case a.broken, a.cancelled && crashed:
			return a.interrupted("protocol-failed")
		case a.cancelled:
			return a.interrupted("cancelled")
		case len(a.inbox) > 0:
			// Part of a cancel is here, so the host may have accepted it.
			return a.interrupted("protocol-failed")
		case a.expired():
			return a.interrupted("deadline-exceeded")
		case reply == nil:
			// The activity is missing, crashed or has a result that can't be sent.
			return a.interrupted("protocol-failed")
		}
		return reply
	})
	return err
}

func (a *attempt) interrupted(kind string) []byte {
	name, message := "ProtocolFailed", "The attempt has no valid outcome."
	switch kind {
	case "cancelled":
		name, message = "Cancelled", "The host cancelled this attempt."
	case "deadline-exceeded":
		name, message = "DeadlineExceeded", "The deadline passed."
	}
	failure := Failure{Code: kind, Name: name, Message: message}
	return a.encode(map[string]any{"type": kind, "error": failure.record()})
}

// encode returns the next frame, or nil if it is too large. Hold writing.
func (a *attempt) encode(fields map[string]any) []byte {
	record := maps.Clone(fields)
	maps.Copy(record, map[string]any{
		"protocol": "wharfie.activity", "protocolVersion": 1.0,
		"attemptId": a.id, "sequence": float64(a.sequence + 1),
	})
	return encodeFrame(record)
}

// send writes one frame and returns how many bytes went out. Until the first one does, it calls
// choose again whenever stdout may have room, because the answer can change while the host isn't
// reading. choose returns nil to send nothing. A frame that has started is always finished.
func send(output syscall.RawConn, choose func() []byte) (sent int, err error) {
	var frame []byte
	var failed error
	err = output.Write(func(fd uintptr) bool {
		for {
			if sent == 0 {
				if frame = choose(); frame == nil {
					return true
				}
			}
			n, err := syscall.Write(int(fd), frame[sent:])
			switch {
			case err == syscall.EINTR:
				continue
			case err == syscall.EAGAIN:
				return false // wait for room
			case err != nil:
				failed = err
				return true
			}
			if sent += n; sent == len(frame) {
				return true
			}
		}
	})
	if err == nil {
		err = failed
	}
	return sent, err
}

// now is the clock that deadlines follow.
var now = time.Now

func envelope(fields map[string]any, kind string) bool {
	return fields["protocol"] == "wharfie.activity" && fields["protocolVersion"] == 1.0 &&
		fields["type"] == kind
}

// hash stores an ID that is a prefix and a SHA-256.
func hash(tree any, prefix string, id *string) bool {
	*id, _ = tree.(string)
	digest, ok := strings.CutPrefix(*id, prefix)
	return ok && len(digest) == hashLength && strings.Trim(digest, hashAlphabet) == ""
}

func validError(tree any) bool {
	fields, _ := tree.(map[string]any)
	code, _ := fields["code"].(string)
	name, _ := fields["name"].(string)
	_, message := fields["message"].(string)
	details, object := fields["details"].(map[string]any)
	return closed(tree, []string{"code", "name", "message", "details"}) && validID(code) &&
		len(name) >= 1 && len(name) <= 512 && message && object && within(details, maxNesting)
}
