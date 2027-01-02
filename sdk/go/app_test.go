package wharfie

import (
	"fmt"
	"maps"
	"strings"
	"testing"
)

func app(steps ...Step) App {
	return App{ID: "app", Activities: []string{"go", "stop"}, Workflows: map[string]Workflow{"main": steps}}
}

func run(input Input) ActivityStep { return ActivityStep{ID: "run", Activity: "go", Input: input} }

func TestDescribe(t *testing.T) {
	got, err := Describe(app(
		run(WorkflowInput()),
		TimerStep{ID: "wait", DelayMs: 5},
		ActivityStep{ID: "end", Activity: "stop", Input: StepOutput("wait")},
		ActivityStep{ID: "fixed", Activity: "go", Input: Literal(map[string]any{"n": []any{1.5, nil}})},
	).Contract(M1()))
	want := `{"contract":{"activities":["go","stop"],"appId":"app",` +
		`"capabilities":["linear","timer","unsafe-activity"],"interpreterPrefix":[],` +
		`"operatorVersion":1,"processVersion":1,"profile":"m1.timer.v1","protocolVersion":1,` +
		`"roles":{"activity":"handler","cli":"handler","mapper":"handler"},` +
		`"settings":["WHARFIE_SETTING_WITNESS"],"workflows":{"main":{"steps":[` +
		`{"activity":"go","id":"run","input":{"kind":"workflow-input"},"kind":"activity"},` +
		`{"delayMs":5,"id":"wait","kind":"timer"},` +
		`{"activity":"stop","id":"end","input":{"kind":"step-output","step":"wait"},"kind":"activity"},` +
		`{"activity":"go","id":"fixed","input":{"kind":"literal","value":{"n":[1.5,null]}},` +
		`"kind":"activity"}]}}},"descriptorVersion":1,"kind":"wharfie.portable.descriptor",` +
		`"revisionScheme":"wharfie:portable-revision:v1"}`
	if err != nil || string(got) != want {
		t.Errorf("got %s, %v\nwant %s", got, err, want)
	}
}

// These are mistakes that only a Go declaration can have.
func TestDescribeRefuses(t *testing.T) {
	timed := run(WorkflowInput())
	timed.TimeoutMs = 1
	for name, app := range map[string]App{
		"empty":       {},
		"no-step":     app(),
		"nil-step":    app(nil),
		"no-input":    app(run(Input{})),
		"no-delay":    app(TimerStep{ID: "wait"}),
		"signal":      app(SignalStep{ID: "wait"}),
		"timeout":     app(timed),
		"not-utf8":    app(run(Literal("\xff"))),
		"not-a-value": app(run(Literal(func() {}))),
	} {
		t.Run(name, func(t *testing.T) {
			if got, err := Describe(app.Contract(M1())); err == nil {
				t.Errorf("described as %s", got)
			}
		})
	}
}

// These are in JSON's shape, like a declaration from another tool.
func TestCheckRefuses(t *testing.T) {
	plan := func(steps ...any) map[string]any {
		return map[string]any{"main": map[string]any{"steps": steps}}
	}
	step := func(id string, changes map[string]any) map[string]any {
		fields := map[string]any{
			"id": id, "kind": "activity", "activity": "go", "input": map[string]any{"kind": "workflow-input"},
		}
		maps.Copy(fields, changes)
		return fields
	}
	many := func(n int) (names []string, steps []any, workflows map[string]any) {
		workflows = map[string]any{}
		for i := range n {
			id := fmt.Sprintf("x%02d", i)
			names, steps = append(names, id), append(steps, step(id, nil))
			workflows[id] = plan(step(id, nil))["main"]
		}
		return names, steps, workflows
	}
	names, steps, workflows := many(maxItems)
	moreNames, moreSteps, moreWorkflows := many(maxItems + 1)
	input := func(fields map[string]any) map[string]any {
		return map[string]any{"workflows": plan(step("a", nil), step("b", map[string]any{"input": fields}))}
	}
	steady := plan(step("a", nil))
	for name, test := range map[string]struct {
		changes map[string]any
		valid   bool
	}{
		"unchanged":       {nil, true},
		"profile":         {map[string]any{"operatorVersion": 2}, false},
		"capability":      {map[string]any{"capabilities": []string{"linear", "signal", "timer", "unsafe-activity"}}, false},
		"extra":           {map[string]any{"workloads": map[string]any{}}, false},
		"app-id":          {map[string]any{"appId": "a--b"}, false},
		"app-id-letters":  {map[string]any{"appId": "a_b"}, false},
		"app-id-63":       {map[string]any{"appId": strings.Repeat("a", 63)}, true},
		"app-id-64":       {map[string]any{"appId": strings.Repeat("a", 64)}, false},
		"activities-64":   {map[string]any{"activities": append([]string{"go"}, names[1:]...)}, true},
		"activities-65":   {map[string]any{"activities": append([]string{"go"}, moreNames[1:]...)}, false},
		"activities-none": {map[string]any{"activities": []string{}}, false},
		"activity-order":  {map[string]any{"activities": []string{"stop", "go"}}, false},
		"activity-twice":  {map[string]any{"activities": []string{"go", "go"}}, false},
		"activity-id":     {map[string]any{"activities": []string{"go", "stop-"}}, false},
		"workflows-64":    {map[string]any{"workflows": workflows}, true},
		"workflows-65":    {map[string]any{"workflows": moreWorkflows}, false},
		"workflows-none":  {map[string]any{"workflows": map[string]any{}}, false},
		"workflow-id":     {map[string]any{"workflows": map[string]any{"Main": steady["main"]}}, false},
		"plan-extra":      {map[string]any{"workflows": map[string]any{"main": map[string]any{"steps": steps, "x": 1}}}, false},
		"steps-64":        {map[string]any{"workflows": plan(steps...)}, true},
		"steps-65":        {map[string]any{"workflows": plan(moreSteps...)}, false},
		"step-id":         {map[string]any{"workflows": plan(step("1a", nil))}, false},
		"step-twice":      {map[string]any{"workflows": plan(step("a", nil), step("a", nil))}, false},
		"step-extra":      {map[string]any{"workflows": plan(step("a", map[string]any{"x": 1}))}, false},
		"step-kind":       {map[string]any{"workflows": plan(step("a", map[string]any{"kind": "sleep"}))}, false},
		"step-activity":   {map[string]any{"workflows": plan(step("a", map[string]any{"activity": "capture"}))}, false},
		"delay":           {map[string]any{"workflows": plan(map[string]any{"id": "a", "kind": "timer", "delayMs": 1.5})}, false},
		"input-earlier":   {input(map[string]any{"kind": "step-output", "step": "a"}), true},
		"input-itself":    {input(map[string]any{"kind": "step-output", "step": "b"}), false},
		"input-extra":     {input(map[string]any{"kind": "workflow-input", "step": "a"}), false},
		"literal-64":      {input(map[string]any{"kind": "literal", "value": levels(maxNesting)}), true},
		"literal-65":      {input(map[string]any{"kind": "literal", "value": levels(maxNesting + 1)}), false},
	} {
		t.Run(name, func(t *testing.T) {
			contract := app(run(WorkflowInput())).Contract(M1())
			maps.Copy(contract, test.changes)
			if err := Check(contract, M1()); (err == nil) != test.valid {
				t.Errorf("got %v", err)
			}
		})
	}
}

func TestCheckUsesCapabilities(t *testing.T) {
	timed := run(WorkflowInput())
	timed.TimeoutMs = 5
	contract := func(capabilities ...string) (contract, fixed map[string]any) {
		fixed = map[string]any{"capabilities": capabilities}
		return app(timed, SignalStep{ID: "wait"}).Contract(fixed), fixed
	}
	if err := Check(contract("deadline", "signal")); err != nil {
		t.Error(err)
	}
	for _, missing := range []string{"deadline", "signal"} {
		if err := Check(contract(missing)); err == nil {
			t.Errorf("accepted a contract with only %s", missing)
		}
	}
}

func levels(depth int) any {
	var value any
	for range depth {
		value = []any{value}
	}
	return value
}

func TestDescriptorLimit(t *testing.T) {
	describe := func(size int) ([]byte, error) {
		return Describe(app(run(Literal(strings.Repeat("x", size)))).Contract(M1()))
	}
	empty, err := describe(0)
	if err != nil {
		t.Fatal(err)
	}
	room := maxBytes - len(empty)
	if largest, err := describe(room); err != nil || len(largest) != maxBytes {
		t.Errorf("got %d bytes, %v", len(largest), err)
	}
	if _, err := describe(room + 1); err == nil {
		t.Error("described one byte too many")
	}
}
