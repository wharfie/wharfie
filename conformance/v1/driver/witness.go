// Native test program. No application SDK, host code or workflow decisions.
package main

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"syscall"
	"time"
	"unicode/utf8"
)

const mode = "WHARFIE_NATIVE_MODE"

// Only the wire probes link nonempty variants (-X main.variant=...). No
// engine, argument, setting or incoming message selects a faulty program.
var variant string

func require(ok bool) {
	if !ok {
		os.Exit(2)
	}
}

func encode(v any) []byte {
	data, err := json.Marshal(v)
	require(err == nil)
	return data
}

func frame(v any) []byte {
	body := encode(v)
	require(len(body) <= 1<<20)
	return append(binary.BigEndian.AppendUint32(nil, uint32(len(body))), body...)
}

func send(b []byte) {
	n, err := os.Stdout.Write(b)
	require(err == nil && n == len(b))
}

func journal(name string, b []byte) {
	path := filepath.Join(os.Getenv("WHARFIE_SETTING_WITNESS"), name)
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND|syscall.O_NOFOLLOW, 0)
	require(err == nil)
	st, err := f.Stat()
	require(err == nil && st.Mode() == 0600)
	n, err := syscall.Write(int(f.Fd()), b)
	require(err == nil && n == len(b) && f.Sync() == nil && f.Close() == nil)
}

// Separate from main and before the first byte of the start, including
// on rehearsal, truncated delivery or a host that never writes anything.
func init() {
	role := os.Getenv(mode)
	if role == "mapper" || (role == "activity" && variant != "") {
		// Keep all observed stdout writes on the initial exec thread,
		// including after the initializer's blocking journal sync.
		runtime.LockOSThread()
	}
	if role == "activity" {
		require(filepath.IsAbs(os.Getenv("WHARFIE_SETTING_WITNESS")))
		journal("init", []byte(fmt.Sprintf("{\"pid\":%d}\n", os.Getpid())))
	}
}

func fragmented() bool {
	return variant == "split" || variant == "regular-file" || variant == "backpressure"
}

func remainder(raw []byte) {
	if variant != "backpressure" {
		send(raw)
		return
	}
	require(syscall.SetNonblock(1, true) == nil)
	for len(raw) > 0 {
		n, err := syscall.Write(1, raw)
		if err == syscall.EAGAIN || err == syscall.EINTR {
			time.Sleep(time.Millisecond)
			continue
		}
		require(err == nil && n > 0)
		raw = raw[n:]
	}
}

func gate(name string) bool {
	_, err := os.Lstat(filepath.Join(os.Getenv("WHARFIE_SETTING_WITNESS"), name))
	require(err == nil || os.IsNotExist(err))
	return err == nil
}

func waitGate() {
	for gate("hold-entry") {
		time.Sleep(time.Millisecond)
	}
}

func helper() {
	signal.Ignore(syscall.SIGTERM)
	journal("helpers", append(encode(map[string]any{
		"attemptId": os.Args[1], "pid": os.Getpid(), "pgid": syscall.Getpgrp(),
	}), '\n'))
	journal("helper-ready", []byte{1})
	if variant == "helper" {
		for {
			time.Sleep(time.Second)
		}
	}
	waitGate()
}

func terminal(id string, result any) []byte {
	doc := map[string]any{"protocol": "wharfie.activity", "protocolVersion": 1,
		"type": "completed", "attemptId": id, "sequence": 1, "result": result}
	switch variant {
	case "failed", "protocol-failed":
		delete(doc, "result")
		doc["type"] = variant
		doc["error"] = map[string]any{"code": "probe", "name": "Probe", "message": "failed", "details": map[string]any{}}
	case "zero-length":
		return []byte{0, 0, 0, 0}
	case "oversize":
		return []byte{0, 16, 0, 1}
	case "short-header":
		return []byte{0, 0}
	case "short-body":
		return []byte{0, 0, 0, 2, '{'}
	case "bad-value":
		return []byte{0, 0, 0, 1, '{'}
	case "extra-key":
		doc["unknown"] = true
	case "wrong-version":
		doc["protocolVersion"] = 2
	case "wrong-attempt":
		doc["attemptId"] = "wla_kCO8msYh1a2x1G5IofEFtGROAS0Ro77QCD2YtF81xJI"
	case "effect":
		doc["type"] = "effect"
	case "effect-request", "effect-request-failed":
		request := map[string]any{
			"protocol": "wharfie.activity", "protocolVersion": 1,
			"type": "effect-request", "attemptId": id, "sequence": 1,
			"effectId": "effect-1", "capability": "store", "operation": "write",
			"input": map[string]any{}, "requestedReplayProperties": []string{"idempotent"},
		}
		doc["sequence"] = 2
		if variant == "effect-request-failed" {
			delete(doc, "result")
			doc["type"] = "failed"
			doc["error"] = map[string]any{"code": "probe", "name": "Probe", "message": "failed", "details": map[string]any{}}
		}
		return append(frame(request), frame(doc)...)
	case "sequence-gap":
		doc["sequence"] = 2
	case "two-terminals":
		first := frame(doc)
		doc["sequence"] = 2
		return append(first, frame(doc)...)
	case "trailing-byte":
		return append(frame(doc), 0)
	}
	return frame(doc)
}

func activity() {
	if gate("observe-header") {
		// Do not consume even one byte. The external observer measures the
		// original delivery channel through worker death and group teardown.
		journal("header", []byte{1})
		for {
			time.Sleep(time.Second)
		}
	}
	var header [4]byte
	_, err := io.ReadFull(os.Stdin, header[:])
	size := binary.BigEndian.Uint32(header[:])
	require(err == nil && size > 0 && size <= 1<<20)
	body := make([]byte, size)
	_, err = io.ReadFull(os.Stdin, body)
	require(err == nil && utf8.Valid(body))
	journal("wire", append(header[:], body...))
	var start struct {
		ActivityID string          `json:"activityId"`
		AttemptID  string          `json:"attemptId"`
		Input      json.RawMessage `json:"input"`
	}
	require(json.Unmarshal(body, &start) == nil)
	entry := map[string]string{"activityId": start.ActivityID, "attemptId": start.AttemptID}
	journal("entries", append(encode(entry), '\n'))
	// A visible append alone is not an acknowledgement of fsync.
	journal("synced", []byte{1})
	if gate("spawn-helper") || variant == "helper" {
		signal.Ignore(syscall.SIGTERM)
		cmd := exec.Command("/proc/self/exe", start.AttemptID)
		cmd.Env = []string{mode + "=helper", "WHARFIE_SETTING_WITNESS=" + os.Getenv("WHARFIE_SETTING_WITNESS")}
		require(cmd.Start() == nil)
		if variant == "helper" {
			for {
				info, err := os.Stat(filepath.Join(os.Getenv("WHARFIE_SETTING_WITNESS"), "helper-ready"))
				require(err == nil)
				if info.Size() == 1 {
					break
				}
				time.Sleep(time.Millisecond)
			}
		} else {
			require(cmd.Wait() == nil)
		}
	}
	waitGate()

	var in struct {
		Path   string `json:"path"`
		SHA256 string `json:"sha256"`
		Bytes  int    `json:"bytes"`
	}
	require(json.Unmarshal(start.Input, &in) == nil && filepath.IsAbs(in.Path))
	f, err := os.Open(in.Path)
	require(err == nil)
	data, err := io.ReadAll(io.LimitReader(f, 1<<20+1))
	require(err == nil && len(data) <= 1<<20 && f.Close() == nil)
	sum := fmt.Sprintf("%x", sha256.Sum256(data))
	current := map[string]any{"path": in.Path, "bytes": len(data), "sha256": sum}
	result := current
	if start.ActivityID == "verify" {
		result = map[string]any{"original": start.Input, "current": current,
			"stable": in.SHA256 == sum && in.Bytes == len(data)}
	} else {
		require(start.ActivityID == "capture")
	}
	reply := terminal(start.AttemptID, result)
	fmt.Fprintln(os.Stderr, "private-witness-sentinel")
	if fragmented() && start.ActivityID == "capture" {
		if variant == "backpressure" {
			large := make([]byte, 4+1<<20)
			binary.BigEndian.PutUint32(large, 1<<20)
			large[4] = '{'
			for i := 5; i < len(large); i++ {
				large[i] = ' '
			}
			copy(large[len(large)-len(reply)+5:], reply[5:])
			reply = large
		}
		// Acknowledged pauses make the short writes observable even on
		// transports that coalesce writes or report temporary EOF.
		for i, piece := range [][]byte{reply[:1], reply[1:4], reply[4:5]} {
			send(piece)
			journal("fragments", []byte{byte(len(piece))})
			for gate(fmt.Sprintf("pause-%d", i)) {
				time.Sleep(time.Millisecond)
			}
		}
		remainder(reply[5:])
		journal("wire", reply)
	} else {
		// Finish the synced fixture journal before sending. The independent
		// observer still requires the actual accepted write, EOF and exit.
		journal("wire", reply)
		send(reply)
	}
	if variant == "bad-exit" {
		os.Exit(1)
	}
}

func main() {
	switch os.Getenv(mode) {
	case "cli":
		send(append(encode(os.Args[1:]), '\n'))
		_, err := io.Copy(os.Stdout, os.Stdin)
		require(err == nil)
		fmt.Fprintln(os.Stderr, "cli")
		os.Exit(7)
	case "mapper":
		require(len(os.Args) == 2)
		if variant == "mapper-timeout" {
			time.Sleep(30 * time.Second)
			os.Exit(2)
		}
		p := os.Args[1]
		require(filepath.IsAbs(p) && len(p) <= 4096 && utf8.ValidString(p))
		reply := frame(map[string]any{"processVersion": 1, "input": map[string]string{"path": p}})
		switch variant {
		case "mapper-malformed":
			reply = []byte{0, 0, 0, 1, '{'}
		case "mapper-trailing":
			reply = append(reply, 0)
		}
		send(reply)
		if variant == "mapper-exit" {
			os.Exit(1)
		}
	case "activity":
		require(len(os.Args) == 1)
		activity()
	case "helper":
		helper()
	default:
		os.Exit(2)
	}
}
