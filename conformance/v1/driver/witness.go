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
	"path/filepath"
	"syscall"
	"time"
	"unicode/utf8"
)

const mode = "WHARFIE_NATIVE_MODE"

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
	if os.Getenv(mode) == "activity" {
		require(filepath.IsAbs(os.Getenv("WHARFIE_SETTING_WITNESS")))
		journal("init", []byte(fmt.Sprintf("{\"pid\":%d}\n", os.Getpid())))
	}
}

func gate(name string) bool {
	_, err := os.Lstat(filepath.Join(os.Getenv("WHARFIE_SETTING_WITNESS"), name))
	require(err == nil || os.IsNotExist(err))
	return err == nil
}

func activity() {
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
	if gate("hold-helper") {
		cmd := exec.Command("/proc/self/exe")
		cmd.Env = []string{mode + "=helper"}
		require(cmd.Start() == nil)
		journal("helpers", []byte(fmt.Sprintf("%d\n", cmd.Process.Pid)))
	}
	for gate("hold-entry") {
		time.Sleep(time.Millisecond)
	}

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
	reply := frame(map[string]any{"protocol": "wharfie.activity", "protocolVersion": 1,
		"type": "completed", "attemptId": start.AttemptID, "sequence": 1, "result": result})
	send(reply)
	journal("wire", reply)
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
		p := os.Args[1]
		require(filepath.IsAbs(p) && len(p) <= 4096 && utf8.ValidString(p))
		send(frame(map[string]any{"processVersion": 1, "input": map[string]string{"path": p}}))
	case "activity":
		require(len(os.Args) == 1)
		activity()
	case "helper":
		for {
			time.Sleep(time.Second)
		}
	default:
		os.Exit(2)
	}
}
