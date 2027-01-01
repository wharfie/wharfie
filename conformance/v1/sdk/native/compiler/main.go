// Native staging control only. No SDK, engine, fixture files or handler imports.
package main

import (
	"encoding/json"
	"io"
	"os"
	"reflect"
	"regexp"
	"slices"
)

func check(ok bool) {
	if !ok {
		os.Exit(64)
	}
}

var id = regexp.MustCompile(`^[a-z][a-z0-9]*(-[a-z0-9]+)*$`)

func identifier(value any) string {
	name, ok := value.(string)
	check(ok && len(name) <= 63 && id.MatchString(name))
	return name
}

func fields(value any) object {
	obj, ok := value.(object)
	check(ok && obj != nil)
	return obj
}

func positive(value any) {
	n, ok := value.(float64)
	check(ok && n >= 1 && n <= 9007199254740991 && n == float64(int64(n)))
}

func literalDepth(value any, remaining int) {
	switch v := value.(type) {
	case []any:
		check(remaining > 0)
		for _, item := range v {
			literalDepth(item, remaining-1)
		}
	case object:
		check(remaining > 0)
		for _, item := range v {
			literalDepth(item, remaining-1)
		}
	}
}

func validate(plan object, activities []any, local bool) {
	steps, ok := plan["steps"].([]any)
	check(ok && len(plan) == 1 && len(steps) > 0 && len(steps) <= 64)
	seen := map[string]bool{}
	for _, item := range steps {
		step := fields(item)
		key := identifier(step["id"])
		check(!seen[key])
		switch step["kind"] {
		case "signal":
			check(local && len(step) == 2)
		case "timer":
			check(len(step) == 3)
			positive(step["delayMs"])
		case "activity":
			check(slices.Contains(activities, any(identifier(step["activity"]))))
			if timeout, timed := step["timeoutMs"]; timed {
				check(local && len(step) == 5)
				positive(timeout)
			} else {
				check(len(step) == 4)
			}
			selector := fields(step["input"])
			switch selector["kind"] {
			case "workflow-input":
				check(len(selector) == 1)
			case "literal":
				_, present := selector["value"]
				check(present && len(selector) == 2)
				literalDepth(selector["value"], 64)
			case "step-output":
				check(len(selector) == 2 && seen[identifier(selector["step"])])
			default:
				check(false)
			}
		default:
			check(false)
		}
		seen[key] = true
	}
}

func main() {
	check(len(os.Environ()) == 0 && len(os.Args) == 2)
	// Check the original decimal tokens before testing integer fields. A
	// default float64 decode would turn 1.0000000000000001 into a valid 1.
	raw, err := io.ReadAll(io.LimitReader(os.Stdin, (1<<20)+1))
	check(err == nil && len(raw) <= 1<<20)
	changes := parse(raw)
	check(changes != nil)
	local := os.Args[1] == "local"
	check(local || os.Args[1] == "m1")

	input := object{"kind": "workflow-input"}
	prior := func(step string) object { return object{"kind": "step-output", "step": step} }
	literal := func(v any) object { return object{"kind": "literal", "value": v} }
	call := func(key, activity string, selector object) object {
		return object{"kind": "activity", "id": key, "activity": activity, "input": selector}
	}
	plan := func(steps ...any) object { return object{"steps": steps} }
	wait := object{"id": "wait", "kind": "timer", "delayMs": 2000.0}
	app := object{
		"roles":    object{"cli": "handler", "mapper": "handler", "activity": "handler"},
		"settings": []any{"WHARFIE_SETTING_WITNESS"}, "protocolVersion": 1.0, "processVersion": 1.0,
	}
	doc := object{"contract": app}
	// Use the same JSON value types on both sides of the overlay comparison.
	activities := []any{"capture", "verify"}
	if local {
		doc["kind"], doc["exampleVersion"] = "wharfie.sdk.example", 1
		app["appId"] = "sdk-example"
		app["capabilities"] = []any{"cancel", "deadline", "linear", "logs", "signal", "timer", "unsafe-activity"}
		activities = []any{"burst", "canonical", "echo", "fail", "note", "pause", "write"}
		pause := call("pause", "pause", input)
		pause["timeoutMs"] = 1500.0
		app["workflows"] = object{
			"flow": plan(call("first", "echo", input), call("copy", "echo", prior("first")),
				wait, call("clock", "echo", prior("wait")), object{"kind": "signal", "id": "approved"},
				call("review", "note", prior("approved")), call("done", "echo", literal([]any{"ready", nil}))),
			"failure":   plan(call("stop", "fail", literal(nil))),
			"interrupt": plan(pause),
			"publish":   plan(call("append", "write", literal("post"))),
		}
	} else {
		doc["kind"], doc["descriptorVersion"] = "wharfie.portable.descriptor", 1
		doc["revisionScheme"] = "wharfie:portable-revision:v1"
		app["appId"], app["profile"] = "steady-file", "m1.timer.v1"
		app["operatorVersion"], app["interpreterPrefix"] = 1.0, []any{}
		app["capabilities"] = []any{"linear", "timer", "unsafe-activity"}
		app["workflows"] = object{"check": plan(call("capture", "capture", input), wait,
			call("verify", "verify", prior("capture")))}
	}
	app["activities"] = activities
	for key, value := range changes {
		original, known := app[key]
		check(known && (key == "workflows" || key == "appId" || reflect.DeepEqual(value, original)))
		app[key] = value
	}
	identifier(app["appId"])
	workflows := fields(app["workflows"])
	check(len(workflows) >= 1 && len(workflows) <= 64)
	for key, workflow := range workflows {
		identifier(key)
		validate(fields(workflow), activities, local)
	}
	check(json.NewEncoder(os.Stdout).Encode(doc) == nil)
}
