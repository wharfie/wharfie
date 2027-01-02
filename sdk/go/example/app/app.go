// Package app has the example's declarations. They name activities but can't reach their code.
package app

import wharfie "github.com/wharfie/wharfie/sdk/go"

// SteadyFile is the M1 application from the first-proof descriptor.
var SteadyFile = wharfie.App{
	ID:         "steady-file",
	Activities: []string{"capture", "verify"},
	Workflows: map[string]wharfie.Workflow{
		"check": {
			wharfie.ActivityStep{ID: "capture", Activity: "capture", Input: wharfie.WorkflowInput()},
			wharfie.TimerStep{ID: "wait", DelayMs: 2000},
			wharfie.ActivityStep{ID: "verify", Activity: "verify", Input: wharfie.StepOutput("capture")},
		},
	},
}

// SDKExample is the SDK kit's local application. Its signal and timeout are beyond M1.
var SDKExample = wharfie.App{
	ID:         "sdk-example",
	Activities: []string{"burst", "canonical", "echo", "fail", "note", "pause", "write"},
	Workflows: map[string]wharfie.Workflow{
		"flow": {
			wharfie.ActivityStep{ID: "first", Activity: "echo", Input: wharfie.WorkflowInput()},
			wharfie.ActivityStep{ID: "copy", Activity: "echo", Input: wharfie.StepOutput("first")},
			wharfie.TimerStep{ID: "wait", DelayMs: 2000},
			wharfie.ActivityStep{ID: "clock", Activity: "echo", Input: wharfie.StepOutput("wait")},
			wharfie.SignalStep{ID: "approved"},
			wharfie.ActivityStep{ID: "review", Activity: "note", Input: wharfie.StepOutput("approved")},
			wharfie.ActivityStep{ID: "done", Activity: "echo", Input: wharfie.Literal([]any{"ready", nil})},
		},
		"failure": {
			wharfie.ActivityStep{ID: "stop", Activity: "fail", Input: wharfie.Literal(nil)},
		},
		"interrupt": {
			wharfie.ActivityStep{
				ID: "pause", Activity: "pause", Input: wharfie.WorkflowInput(), TimeoutMs: 1500,
			},
		},
		"publish": {
			wharfie.ActivityStep{ID: "append", Activity: "write", Input: wharfie.Literal("post")},
		},
	},
}
