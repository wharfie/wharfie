package main

import (
	"strings"
	"testing"
)

func TestCompile(t *testing.T) {
	// A literal that fills whatever room a declaration leaves.
	plan := func(size int) string {
		return `{"workflows":{"fill":{"steps":[{"id":"fill","kind":"activity","activity":"ACTIVITY",` +
			`"input":{"kind":"literal","value":"` + strings.Repeat("x", size) + `"}}]}}}`
	}
	for mode, activity := range map[string]string{"m1": "capture", "local": "echo"} {
		t.Run(mode+"-bytes", func(t *testing.T) {
			fill := func(size int) ([]byte, error) {
				return compile([]string{mode}, strings.NewReader(strings.Replace(plan(size), "ACTIVITY", activity, 1)))
			}
			empty, err := fill(0)
			if err != nil {
				t.Fatal(err)
			}
			room := maxBytes - len(empty)
			if largest, err := fill(room); err != nil || len(largest) != maxBytes {
				t.Errorf("got %d bytes, %v", len(largest), err)
			}
			if _, err := fill(room + 1); err == nil {
				t.Error("declared one byte too many")
			}
		})
	}

	spaces := strings.Repeat(" ", maxBytes-2)
	for name, test := range map[string]struct {
		args  []string
		stdin string
		valid bool
	}{
		"unchanged":       {[]string{"m1"}, "{}", true},
		"input-max":       {[]string{"m1"}, "{}" + spaces, true},
		"input-over":      {[]string{"m1"}, "{} " + spaces, false},
		"repeated":        {[]string{"m1"}, `{"appId":"a","appId":"b"}`, false},
		"repeated-escape": {[]string{"local"}, `{"appId":"a","app\u0049d":"b"}`, false},
		"repeated-deep":   {[]string{"m1"}, `{"roles":{"cli":"x","cli":"handler","mapper":"handler","activity":"handler"}}`, false},
		"null":            {[]string{"m1"}, "null", false},
		"two-values":      {[]string{"m1"}, "{}{}", false},
		"no-argument":     {nil, "{}", false},
		"extra-argument":  {[]string{"m1", "local"}, "{}", false},
		"unknown":         {[]string{"m2"}, "{}", false},
	} {
		t.Run(name, func(t *testing.T) {
			output, err := compile(test.args, strings.NewReader(test.stdin))
			if (err == nil) != test.valid || (len(output) > 0) != test.valid {
				t.Errorf("got %.200q, %v", output, err)
			}
		})
	}
}
