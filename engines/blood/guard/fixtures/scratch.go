// Leave real scratch contents behind. The locked conformance handler never
// writes there. Any failed step exits 2, so the expected exit status also
// proves that the contents existed.
package main

import (
	"encoding/binary"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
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
	default:
		os.Exit(2)
	}
	body, err := json.Marshal(map[string]any{"protocol": "wharfie.activity", "protocolVersion": 1,
		"type": "completed", "attemptId": start.AttemptID, "sequence": 1, "result": nil})
	check(err == nil)
	reply := append(binary.BigEndian.AppendUint32(nil, uint32(len(body))), body...)
	count, err := os.Stdout.Write(reply)
	check(err == nil && count == len(reply))
	os.Exit(code)
}
