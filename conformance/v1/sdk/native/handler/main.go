// Purpose-built ELF peer for the public check command. Not the Go SDK.
package main

import (
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"
)

var witness = os.Getenv("WHARFIE_SETTING_WITNESS")

func check(ok bool) {
	if !ok {
		os.Exit(64)
	}
}

func mark(name string, row object) {
	f, err := os.OpenFile(filepath.Join(witness, name), os.O_APPEND|os.O_WRONLY, 0)
	check(err == nil)
	_, err = f.Write(append(encode(row), '\n'))
	check(err == nil && f.Sync() == nil && f.Close() == nil)
}

func init() {
	if os.Getenv("WHARFIE_NATIVE_MODE") == "activity" {
		mark("init", object{"pid": os.Getpid()})
	}
}

func main() {
	args := os.Args[1:]
	if len(args) == 1 && args[0] == "--helper" {
		time.Sleep(time.Hour)
		return
	}
	// In particular, no staged compiler beside the handler.
	files, err := os.ReadDir(filepath.Dir(os.Args[0]))
	check(err == nil && len(files) == 1 && files[0].Name() == filepath.Base(os.Args[0]))
	switch os.Getenv("WHARFIE_NATIVE_MODE") {
	case "cli":
		cli(args)
	case "mapper":
		check(len(os.Environ()) == 1)
		if len(args) != 1 || !strings.HasPrefix(args[0], "/") || !utf8.ValidString(args[0]) || len(args[0]) > 4096 {
			os.Exit(2)
		}
		send(object{"processVersion": 1, "input": object{"path": args[0]}})
	case "activity":
		check(len(args) == 0 && len(os.Environ()) == 2)
		activity()
	default:
		os.Exit(1)
	}
}

func cli(args []string) {
	if len(args) == 1 && args[0] == "--terminate" {
		check(syscall.Kill(os.Getpid(), syscall.SIGTERM) == nil)
		time.Sleep(time.Hour)
	} else if len(args) == 1 && args[0] == "--cwd" {
		data, err := os.ReadFile("message")
		check(err == nil)
		fmt.Printf("%s:%s\n", data, os.Getenv("SDK_CLI_LABEL"))
	} else if len(args) == 2 && args[0] == "--raw" {
		fmt.Print(args[1])
	} else {
		fmt.Printf("%s\n", encode(args))
		_, err := io.Copy(os.Stdout, os.Stdin)
		check(err == nil)
		fmt.Fprintln(os.Stderr, "cli")
		os.Exit(7)
	}
}

func pending() bool {
	var set syscall.FdSet
	set.Bits[0] = 1
	for {
		n, err := syscall.Select(1, &set, nil, nil, &syscall.Timeval{})
		if err != syscall.EINTR {
			check(err == nil)
			return n != 0
		}
	}
}

func frame() object {
	var size uint32
	if binary.Read(os.Stdin, binary.BigEndian, &size) != nil || size == 0 || size > 1<<20 {
		return nil
	}
	body := make([]byte, size)
	_, err := io.ReadFull(os.Stdin, body)
	check(err == nil)
	return parse(body)
}

func send(value object) {
	body := encode(value)
	check(binary.Write(os.Stdout, binary.BigEndian, uint32(len(body))) == nil)
	_, err := os.Stdout.Write(body)
	check(err == nil)
}

func protocol(m object) bool {
	return m["protocol"] == "wharfie.activity" && m["protocolVersion"] == 1.0
}

func validCancel(id string) bool {
	m := frame()
	reason, ok := m["reason"].(object)
	return ok && protocol(m) && len(m) == 5 && m["type"] == "cancel" && m["attemptId"] == id &&
		len(reason) == 4 && reason["code"] == "stop" && reason["name"] == "Stop" &&
		reason["message"] == "stop 𐀀" && reason["details"] != nil && !pending()
}

func activity() {
	m := frame()
	check(protocol(m) && m["type"] == "start" && string(encode(m["caller"])) == `{"metadata":{}}`)
	key, _ := m["activityId"].(string)
	valid, _ := regexp.MatchString(`^[a-z][a-z0-9]*(-[a-z0-9]+)*$`, key)
	fence, _ := m["fencingToken"].(string)
	input, present := m["input"]
	check(valid && len(key) <= 63 && len(fence) >= 1 && len(fence) <= 512 && present)
	checkDepth(input, 64)
	for field, prefix := range map[string]string{"revisionId": "wrv1", "runId": "wfr", "invocationId": "wfi", "attemptId": "wla"} {
		value, _ := m[field].(string)
		ok, _ := regexp.MatchString("^"+prefix+`_[A-Za-z0-9_-]{43}$`, value)
		check(ok)
	}
	var due time.Time
	if value, timed := m["deadlineUnixMs"]; timed {
		ms, ok := value.(float64)
		check(ok && ms >= 1 && ms == float64(int64(ms)) && len(m) == 12)
		due = time.UnixMilli(int64(ms))
	} else {
		check(len(m) == 11)
	}
	id := m["attemptId"].(string)
	seq := 0
	emit := func(kind string, body object) {
		seq++
		body["protocol"], body["protocolVersion"] = "wharfie.activity", 1
		body["attemptId"], body["sequence"], body["type"] = id, seq, kind
		send(body)
	}
	log := func(message string, fields object) {
		emit("log", object{"level": "info", "message": message, "fields": fields})
	}
	stop := func(kind string) {
		emit(kind, object{"error": object{"code": "native", "name": "Peer", "message": kind, "details": object{}}})
	}
	if pending() {
		if validCancel(id) {
			stop("cancelled")
		} else {
			stop("protocol-failed")
		}
		return
	}
	if !due.IsZero() && !time.Now().Before(due) {
		stop("deadline-exceeded")
		return
	}
	if !slices.Contains(strings.Fields("capture verify burst canonical echo fail note pause write"), key) {
		stop("protocol-failed")
		return
	}
	mark("entries", object{"attemptId": id, "activityId": key})
	value := input
	switch key {
	case "pause":
		if input == "expire" {
			time.Sleep(time.Until(due))
			stop("deadline-exceeded")
			return
		}
		reply := make(chan bool, 1)
		go func() { reply <- validCancel(id) }()
		message := "ready"
		if input == "pressure" {
			message += strings.Repeat("x", 65536)
		}
		log(message, object{})
		if !<-reply {
			stop("protocol-failed")
			return
		}
		if input == "across" {
			time.Sleep(time.Until(due))
		}
		log("cleanup", object{})
		stop("cancelled")
		return
	case "write":
		log("before", object{})
		if _, err := os.Stat(filepath.Join(witness, "hold-before")); err == nil {
			time.Sleep(time.Hour)
		}
		mark("destination", object{"attemptId": id, "value": input})
		_, err := os.Stat(filepath.Join(witness, "hold-after"))
		if err == nil {
			child, err := os.StartProcess(os.Args[0], []string{os.Args[0], "--helper"}, &os.ProcAttr{Env: []string{}})
			check(err == nil)
			mark("helper", object{"pid": child.Pid})
		}
		log("after", object{})
		if err == nil {
			time.Sleep(time.Hour)
		}
		value = "posted"
	case "fail":
		emit("failed", object{"error": object{"code": "bad-input", "name": "InputError",
			"message": "bad input", "details": object{"at": 2}}})
		return
	case "capture", "verify":
		path := input.(object)["path"].(string)
		data, err := os.ReadFile(path)
		check(err == nil)
		current := object{"path": path, "bytes": len(data), "sha256": fmt.Sprintf("%x", sha256.Sum256(data))}
		value = current
		if key == "verify" {
			value = object{"original": input, "current": current, "stable": canonical(input) == canonical(current)}
		}
	case "burst":
		for _, n := range input.(object)["logs"].([]any) {
			log(strings.Repeat("x", int(n.(float64))), object{})
		}
		value = strings.Repeat("x", int(input.(object)["tail"].(float64)))
	case "canonical":
		value = canonical(input)
	case "note":
		log("approved", input.(object))
	}
	emit("completed", object{"result": value})
}
