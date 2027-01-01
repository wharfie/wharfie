// Supplemental senders only. The conformance handler and its linked variants
// are built separately from the unmodified driver source.
package main

import (
	"encoding/binary"
	"encoding/json"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
)

var variant string

func check(ok bool) {
	if !ok {
		os.Exit(2)
	}
}

func encode(v any) []byte {
	body, err := json.Marshal(v)
	check(err == nil)
	return body
}

func send(body []byte) {
	check(len(body) > 0 && len(body) <= 1<<20)
	raw := append(binary.BigEndian.AppendUint32(nil, uint32(len(body))), body...)
	f, err := os.OpenFile(filepath.Join(os.Getenv("WHARFIE_SETTING_WITNESS"), "wire"),
		os.O_WRONLY|os.O_APPEND|syscall.O_NOFOLLOW, 0)
	check(err == nil)
	n, err := f.Write(raw)
	check(err == nil && n == len(raw) && f.Sync() == nil && f.Close() == nil)
	n, err = os.Stdout.Write(raw)
	check(err == nil && n == len(raw))
}

func main() {
	runtime.LockOSThread()
	signal.Ignore(syscall.SIGTERM)
	var n uint32
	check(binary.Read(os.Stdin, binary.BigEndian, &n) == nil && n > 0 && n <= 1<<20)
	raw := make([]byte, n)
	_, err := io.ReadFull(os.Stdin, raw)
	var start struct{ AttemptID string }
	check(err == nil && json.Unmarshal(raw, &start) == nil && len(start.AttemptID) == 47)
	f, err := os.OpenFile(filepath.Join(os.Getenv("WHARFIE_SETTING_WITNESS"), "wire"),
		os.O_WRONLY|os.O_APPEND|syscall.O_NOFOLLOW, 0)
	check(err == nil)
	count, err := f.Write(append(binary.BigEndian.AppendUint32(nil, n), raw...))
	check(err == nil && count == len(raw)+4 && f.Sync() == nil && f.Close() == nil)
	base := func(kind string, seq int) map[string]any {
		return map[string]any{"protocol": "wharfie.activity", "protocolVersion": 1,
			"type": kind, "attemptId": start.AttemptID, "sequence": seq}
	}
	terminal := base("completed", 1)
	terminal["result"] = nil
	switch variant {
	case "request":
		request := base("effect-request", 1)
		request["effectId"], request["capability"], request["operation"] = "effect-1", "store", "write"
		request["input"], request["requestedReplayProperties"] = map[string]any{}, []string{"idempotent"}
		send(encode(request))
	case "late", "terminal":
		send(encode(terminal))
		if variant == "late" {
			time.Sleep(5150 * time.Millisecond)
			return
		}
	case "raw", "shy", "exact":
		terminal["sequence"], terminal["result"] = 10, 0
		for i := 1; i <= 9; i++ {
			size := 1 << 20
			if i == 9 {
				// Let the observer pin frames before the last physical write.
				path := filepath.Join(os.Getenv("WHARFIE_SETTING_WITNESS"), "last")
				for {
					if _, err := os.Stat(path); err == nil {
						break
					}
					time.Sleep(time.Millisecond)
				}
				if variant != "raw" {
					size -= len(encode(terminal))
					if variant == "shy" {
						size++
					}
				}
			}
			log := base("log", i)
			log["fields"], log["level"], log["message"] = map[string]any{}, "info", ""
			body := encode(log)
			send(append(body, strings.Repeat(" ", size-len(body))...))
		}
		if variant == "exact" {
			send(encode(terminal))
			return
		}
	case "logs":
		for i := 1; i <= 5; i++ {
			log := base("log", i)
			log["fields"], log["level"], log["message"] = map[string]any{}, "info", ""
			log["message"] = strings.Repeat("x", 1<<20-len(encode(log)))
			send(encode(log))
		}
		terminal["sequence"] = 6
		send(encode(terminal))
		return
	default:
		os.Exit(2)
	}
	// Keep the writer open through TERM. No second frame, EOF or input read.
	for {
		time.Sleep(time.Second)
	}
}
