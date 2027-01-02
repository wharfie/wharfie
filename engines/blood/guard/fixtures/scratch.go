// Leave real scratch contents behind, or finish after a shutdown signal. The
// locked conformance handler does neither. Any failed step exits 2, so the
// expected exit status also proves that the contents existed.
package main

import (
	"encoding/binary"
	"encoding/json"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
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

func fill(dir, outside string) {
	// No text encoding accepts this name. The link leaves the tree.
	check(os.WriteFile(filepath.Join(dir, "\xff\xfe"), nil, 0o400) == nil)
	check(os.Symlink(outside, filepath.Join(dir, "link")) == nil)
}

// Exactly n entries in the whole tree, about half of them in a subdirectory.
// No writes: the observer audits every one.
func entries(n int) {
	check(os.Mkdir("nested", 0o700) == nil)
	for i := 1; i < n; i++ {
		name := strconv.Itoa(i)
		if i%2 == 0 {
			name = filepath.Join("nested", name)
		}
		check(syscall.Mknod(name, syscall.S_IFREG|0o600, 0) == nil)
	}
}

// A chain of n directories below scratch, with a file beside each. A new name
// every time: ext4 lists a small directory by name hash, so equal names would
// put the file on the same side of the directory at every level.
func levels(n int) {
	dir := "."
	for i := 0; i < n; i++ {
		check(syscall.Mknod(filepath.Join(dir, "f"+strconv.Itoa(i)), syscall.S_IFREG|0o600, 0) == nil)
		dir = filepath.Join(dir, "d")
		check(os.Mkdir(dir, 0o700) == nil)
	}
}

func main() {
	var n uint32
	check(binary.Read(os.Stdin, binary.BigEndian, &n) == nil && n > 0 && n <= 1<<20)
	raw := make([]byte, n)
	_, err := io.ReadFull(os.Stdin, raw)
	var start struct{ AttemptID string }
	check(err == nil && json.Unmarshal(raw, &start) == nil && len(start.AttemptID) == 47)
	outside := filepath.Join(os.Getenv("WHARFIE_SETTING_WITNESS"), "outside")
	code := 0
	switch variant {
	case "exit-121":
		// The same status as a child that never reached exec.
		check(os.WriteFile("left", []byte("handler"), 0o600) == nil)
		code = 121
	case "residue":
		fill(".", outside)
		for _, dir := range []string{"locked", "closed", "raw\xff"} {
			inner := filepath.Join(dir, "inner")
			check(os.MkdirAll(inner, 0o700) == nil)
			fill(dir, outside)
			fill(inner, outside)
			check(os.Chmod(inner, 0) == nil)
		}
		check(os.Chmod("locked", 0o500) == nil && os.Chmod("closed", 0) == nil)
	case "signalled":
		signal.Ignore(syscall.SIGHUP, syscall.SIGINT, syscall.SIGQUIT,
			syscall.SIGTERM, syscall.SIGUSR1, syscall.SIGUSR2)
		for {
			_, err := os.Lstat(filepath.Join(os.Getenv("WHARFIE_SETTING_WITNESS"), "hold-entry"))
			if os.IsNotExist(err) {
				break
			}
			check(err == nil)
			time.Sleep(time.Millisecond)
		}
	default:
		kind, count, _ := strings.Cut(variant, "-")
		n, err := strconv.Atoi(count)
		check(err == nil && (kind == "entries" || kind == "levels"))
		if kind == "entries" {
			entries(n)
		} else {
			levels(n)
		}
	}
	body, err := json.Marshal(map[string]any{"protocol": "wharfie.activity", "protocolVersion": 1,
		"type": "completed", "attemptId": start.AttemptID, "sequence": 1, "result": nil})
	check(err == nil)
	reply := append(binary.BigEndian.AppendUint32(nil, uint32(len(body))), body...)
	count, err := os.Stdout.Write(reply)
	check(err == nil && count == len(reply))
	os.Exit(code)
}
