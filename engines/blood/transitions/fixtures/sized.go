// Supplemental sender for request sizes. Capture returns one string of the
// byte count named in the witness directory. Any other activity reports the
// exact input it was sent, without interpreting it.
package main

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

func check(ok bool) {
	if !ok {
		os.Exit(2)
	}
}

func main() {
	var n uint32
	check(binary.Read(os.Stdin, binary.BigEndian, &n) == nil && n > 0 && n <= 1<<20)
	raw := make([]byte, n)
	_, err := io.ReadFull(os.Stdin, raw)
	var start struct {
		ActivityID, AttemptID string
		Input                 json.RawMessage
	}
	check(err == nil && json.Unmarshal(raw, &start) == nil && len(start.AttemptID) == 47)
	var result any
	if start.ActivityID == "capture" {
		text, err := os.ReadFile(filepath.Join(os.Getenv("WHARFIE_SETTING_WITNESS"), "size"))
		check(err == nil)
		size, err := strconv.Atoi(string(text))
		check(err == nil && size > 1)
		// Two bytes each, so a count of characters is about half the size.
		result = strings.Repeat("x", size%2) + strings.Repeat("é", size/2)
	} else {
		sum := sha256.Sum256(start.Input)
		result = map[string]any{"bytes": len(start.Input), "sha256": hex.EncodeToString(sum[:])}
	}
	body, err := json.Marshal(map[string]any{"protocol": "wharfie.activity", "protocolVersion": 1,
		"type": "completed", "attemptId": start.AttemptID, "sequence": 1, "result": result})
	check(err == nil && len(body) <= 1<<20)
	frame := append(binary.BigEndian.AppendUint32(nil, uint32(len(body))), body...)
	count, err := os.Stdout.Write(frame)
	check(err == nil && count == len(frame))
}
