package wharfie

import (
	"errors"
	"fmt"
	"maps"
	"reflect"
	"slices"
	"strings"
)

// The most activities, workflows, or steps in one workflow.
const maxItems = 64

// An App declares what an engine may run. It is plain data: building or compiling one starts no
// activity. Every ID is 1 to 63 lowercase letters and digits, in words joined by single hyphens,
// and starts with a letter.
type App struct {
	ID string
	// The activities that the handler answers, in ascending order.
	Activities []string
	Workflows  map[string]Workflow
}

// A Workflow is 1 to 64 steps that run one after another. The last one's output is the result.
type Workflow []Step

// A Step is an [ActivityStep], a [TimerStep] or a [SignalStep]. Its ID is unique in its workflow.
type Step interface {
	fields() map[string]any
}

// An ActivityStep runs an activity.
type ActivityStep struct {
	ID       string
	Activity string
	Input    Input
	// If not zero, how long the step may take. The M1 profile doesn't have this.
	TimeoutMs int64
}

// A TimerStep waits for at least DelayMs.
type TimerStep struct {
	ID      string
	DelayMs int64
}

// A SignalStep waits for a signal. The M1 profile doesn't have this.
type SignalStep struct {
	ID string
}

// An Input selects what an activity receives.
type Input struct {
	selector map[string]any
}

// WorkflowInput is what the mapper returned.
func WorkflowInput() Input {
	return Input{map[string]any{"kind": "workflow-input"}}
}

// StepOutput is the whole output of an earlier step.
func StepOutput(step string) Input {
	return Input{map[string]any{"kind": "step-output", "step": step}}
}

// Literal is a fixed value that [Marshal] accepts, with at most 64 levels.
func Literal(value any) Input {
	return Input{map[string]any{"kind": "literal", "value": value}}
}

func (s ActivityStep) fields() map[string]any {
	fields := map[string]any{
		"id": s.ID, "kind": "activity", "activity": s.Activity, "input": s.Input.selector,
	}
	if s.TimeoutMs != 0 {
		fields["timeoutMs"] = s.TimeoutMs
	}
	return fields
}

func (s TimerStep) fields() map[string]any {
	return map[string]any{"id": s.ID, "kind": "timer", "delayMs": s.DelayMs}
}

func (s SignalStep) fields() map[string]any {
	return map[string]any{"id": s.ID, "kind": "signal"}
}

// M1 returns the contract fields that the m1.timer.v1 profile fixes, including the one setting that
// its test activities read.
func M1() map[string]any {
	return map[string]any{
		"profile":           "m1.timer.v1",
		"capabilities":      []string{"linear", "timer", "unsafe-activity"},
		"operatorVersion":   1,
		"processVersion":    1,
		"protocolVersion":   1,
		"roles":             map[string]string{"cli": "handler", "mapper": "handler", "activity": "handler"},
		"interpreterPrefix": []string{},
		"settings":          []string{"WHARFIE_SETTING_WITNESS"},
	}
}

// Contract returns the app's contract with a profile's fixed fields, in JSON's shape. [Check] and
// [Describe] judge it.
func (a App) Contract(fixed map[string]any) map[string]any {
	workflows := map[string]any{}
	for id, workflow := range a.Workflows {
		steps := []any{}
		for _, step := range workflow {
			if step == nil {
				steps = append(steps, nil)
			} else {
				steps = append(steps, step.fields())
			}
		}
		workflows[id] = map[string]any{"steps": steps}
	}
	contract := map[string]any{"appId": a.ID, "activities": a.Activities, "workflows": workflows}
	maps.Copy(contract, fixed)
	return contract
}

// Describe compiles a contract for the m1.timer.v1 profile into the part of a descriptor that an
// author decides. Packaging adds the engine, the locks and the digests. It is at most 1 MiB, so
// write exactly these bytes: even a final newline can exceed the limit.
func Describe(contract map[string]any) ([]byte, error) {
	if err := Check(contract, M1()); err != nil {
		return nil, err
	}
	descriptor, err := Marshal(map[string]any{
		"kind":              "wharfie.portable.descriptor",
		"descriptorVersion": 1,
		"revisionScheme":    "wharfie:portable-revision:v1",
		"contract":          contract,
	})
	if err != nil {
		return nil, err
	}
	if len(descriptor) > maxBytes {
		return nil, errors.New("the descriptor exceeds 1 MiB")
	}
	return descriptor, nil
}

// Check refuses a contract unless an engine could run it as written. Every field that a profile
// fixes must be exactly that, and its capabilities decide which steps exist. Nothing is ignored,
// converted or filled in.
func Check(contract, fixed map[string]any) error {
	tree, err := normalize(contract)
	if err != nil {
		return err
	}
	rules, err := normalize(fixed)
	if err != nil {
		return err
	}
	fields, _ := tree.(map[string]any)
	profile, _ := rules.(map[string]any)
	for key, value := range profile {
		if got, ok := fields[key]; !ok || !reflect.DeepEqual(got, value) {
			return fmt.Errorf("%s must be %s", key, canonical(nil, value))
		}
	}
	authored := []string{"appId", "activities", "workflows"}
	if !closed(fields, slices.AppendSeq(authored, maps.Keys(profile))) {
		return errors.New("the contract has a missing or unknown field")
	}

	if id, _ := fields["appId"].(string); !validID(id) {
		return errors.New("appId is invalid")
	}
	var activities []string
	list, _ := fields["activities"].([]any)
	for _, value := range list {
		id, _ := value.(string)
		if !validID(id) || len(activities) > 0 && id <= activities[len(activities)-1] {
			return errors.New("activities must be different IDs in ascending order")
		}
		activities = append(activities, id)
	}
	if len(activities) < 1 || len(activities) > maxItems {
		return errors.New("expected 1 to 64 activities")
	}
	workflows, _ := fields["workflows"].(map[string]any)
	if len(workflows) < 1 || len(workflows) > maxItems {
		return errors.New("expected 1 to 64 workflows")
	}
	capabilities, _ := fields["capabilities"].([]any)
	for id, plan := range workflows {
		if !validID(id) {
			return fmt.Errorf("workflow ID %q is invalid", id)
		}
		if err := checkPlan(plan, activities, capabilities); err != nil {
			return fmt.Errorf("workflow %s: %w", id, err)
		}
	}
	return nil
}

func checkPlan(plan any, activities []string, capabilities []any) error {
	fields, _ := plan.(map[string]any)
	steps, _ := fields["steps"].([]any)
	if !closed(plan, []string{"steps"}) || len(steps) < 1 || len(steps) > maxItems {
		return errors.New("expected only 1 to 64 steps")
	}
	var earlier []string
	for i, step := range steps {
		fields, _ := step.(map[string]any)
		id, _ := fields["id"].(string)
		if !validID(id) || slices.Contains(earlier, id) {
			return fmt.Errorf("step %d has an invalid or repeated ID", i)
		}
		if err := checkStep(fields, activities, capabilities, earlier); err != nil {
			return fmt.Errorf("step %s %w", id, err)
		}
		earlier = append(earlier, id)
	}
	return nil
}

func checkStep(fields map[string]any, activities []string, capabilities []any, earlier []string) error {
	names := []string{"id", "kind"}
	kind, _ := fields["kind"].(string)
	switch kind {
	case "activity":
		names = append(names, "activity", "input")
		if name, _ := fields["activity"].(string); !slices.Contains(activities, name) {
			return errors.New("runs an undeclared activity")
		}
		if !validInput(fields["input"], earlier) {
			return errors.New("has an invalid input")
		}
		if slices.Contains(capabilities, any("deadline")) {
			if timeout, timed := fields["timeoutMs"]; timed {
				names = append(names, "timeoutMs")
				if !positive(timeout) {
					return errors.New("has an invalid timeout")
				}
			}
		}
	case "timer", "signal":
		if !slices.Contains(capabilities, any(kind)) {
			return fmt.Errorf("is a %s, which the profile doesn't have", kind)
		}
		if kind == "timer" {
			names = append(names, "delayMs")
			if !positive(fields["delayMs"]) {
				return errors.New("has an invalid delay")
			}
		}
	default:
		return errors.New("has an unknown kind")
	}
	if !closed(fields, names) {
		return errors.New("has a missing or unknown field")
	}
	return nil
}

func validInput(input any, earlier []string) bool {
	fields, _ := input.(map[string]any)
	switch fields["kind"] {
	case "workflow-input":
		return closed(input, []string{"kind"})
	case "step-output":
		step, _ := fields["step"].(string)
		return closed(input, []string{"kind", "step"}) && slices.Contains(earlier, step)
	case "literal":
		return closed(input, []string{"kind", "value"}) && within(fields["value"], maxNesting)
	}
	return false
}

// closed reports whether a tree is an object with exactly these keys.
func closed(tree any, keys []string) bool {
	object, _ := tree.(map[string]any)
	for _, key := range keys {
		if _, ok := object[key]; !ok {
			return false
		}
	}
	return len(object) == len(keys)
}

// positive reports whether a tree is a positive integer. decode has already bounded it.
func positive(tree any) bool {
	n, ok := tree.(float64)
	return ok && n >= 1 && n == float64(int64(n))
}

func validID(id string) bool {
	if len(id) < 1 || len(id) > 63 || id[0] < 'a' || id[0] > 'z' {
		return false
	}
	for word := range strings.SplitSeq(id, "-") {
		if word == "" || strings.Trim(word, "abcdefghijklmnopqrstuvwxyz0123456789") != "" {
			return false
		}
	}
	return true
}
