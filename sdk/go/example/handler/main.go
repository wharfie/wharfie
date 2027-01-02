// Command handler is the example application's one program. The host picks its role through
// WHARFIE_NATIVE_MODE.
package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"syscall"
	"time"
	"unicode/utf8"

	wharfie "github.com/wharfie/wharfie/sdk/go"
	"github.com/wharfie/wharfie/sdk/go/example/activities"
)

func main() {
	if len(os.Environ()) == 0 && len(os.Args) == 2 && os.Args[1] == "--helper" {
		time.Sleep(time.Hour) // the process that the write activity leaves behind
		return
	}
	wharfie.Main(wharfie.Handler{CLI: cli, Mapper: mapper, Activities: activities.All})
}

// mapper takes one absolute path as the input of the check workflow. It never touches the file.
func mapper(args []string) (any, error) {
	if len(args) != 1 || len(args[0]) > 4096 || !utf8.ValidString(args[0]) || args[0] == "" ||
		args[0][0] != '/' {
		return nil, errors.New("expected one absolute path of at most 4096 bytes")
	}
	return map[string]string{"path": args[0]}, nil
}

func cli(args []string) int {
	status, err := run(args)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	return status
}

func run(args []string) (int, error) {
	switch {
	case len(args) == 1 && args[0] == "--terminate":
		if err := syscall.Kill(os.Getpid(), syscall.SIGTERM); err != nil {
			return 0, err
		}
		time.Sleep(time.Hour)
	case len(args) == 1 && args[0] == "--cwd":
		message, err := os.ReadFile("message")
		if err != nil {
			return 0, err
		}
		_, err = fmt.Printf("%s:%s\n", message, os.Getenv("SDK_CLI_LABEL"))
		return 0, err
	case len(args) == 2 && args[0] == "--raw":
		_, err := os.Stdout.WriteString(args[1])
		return 0, err
	}
	line, err := wharfie.Marshal(args)
	if err != nil {
		return 0, err
	}
	if _, err := fmt.Printf("%s\n", line); err != nil {
		return 0, err
	}
	if _, err := io.Copy(os.Stdout, os.Stdin); err != nil {
		return 0, err
	}
	_, err = fmt.Fprintln(os.Stderr, "cli")
	return 7, err
}
