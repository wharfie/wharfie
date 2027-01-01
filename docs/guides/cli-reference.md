# CLI and runtime reference

For a first run, start with the [hello-world quickstart](quickstart.md).
This reference follows the **development checkout**. See the
[v0.0.20 preview guide](recipient-preview.md) for matching downloads and limits.

`wharfie app` works on a source project; `wharfie ops`
operates durable work from source. In a packaged executable, ordinary arguments
belong to your application. `<app> wharfie …` selects its operator commands.

- [Create an app](cli/app.md#create-an-app), [package it](cli/package.md#package-the-app) or [package a native program](native-applications.md).
- [Build a Rust executable without Node](rust-applications.md) and use the [Rust resident operator commands](rust-operations.md). The CLI pages describe the Node host.
- [Serve local MCP tools](cli/mcp.md#serve-local-mcp-tools) from a packaged app.
- [Start a workflow](cli/workflows.md#start-a-durable-workflow), [trigger one from a webhook](workflow-webhooks.md), [deliver a signal](cli/signals.md), or [run a local resident](cli/resident.md#run-a-local-resident).
- [Run a schedule now or join its active run](run-now.md).
- [Inspect work and schedules with `status`](operator-status.md) or [check resident health with `doctor`](operator-status.md#check-an-unattended-worker).
- [Manage a Linux service](cli/service.md#manage-a-linux-service) or [recover its coordinator](../../src/cli/README.md#recover-a-local-coordinator).
- [Back up a stopped packaged app and restore it after machine loss](backup-restore.md).
- [Inspect runs and output](cli/inspection.md#inspect-runs-and-output) or [reconcile an uncertain effect](cli/effects.md#reconcile-an-uncertain-effect).
- [Deploy on AWS or Hetzner](cli/deployment.md#try-the-experimental-deployment-lifecycle) or [check deployment status](cli/deployment-status.md).

## Run from source

[Set up the pinned toolchain](../../contributing/contributing.md#set-up-the-pinned-toolchain)
before `npm ci`. A checkout requires the exact `.nvmrc` Node and
`package.json#packageManager` npm versions. The wider Node range in
`package.json#engines` is for the installed package.

```bash
git clone https://github.com/wharfie/wharfie.git
cd wharfie
npm ci
node ./bin/wharfie --help
```

Tagged previews are deliberately kept off `latest`; see the
[preview release guide](preview-release.md). The CLI examples use `wharfie`
as shorthand for `node ./bin/wharfie` from the repository root.

## Create an app

[Create a manifest and declare the CLI, activities and workflows](cli/app.md#create-an-app).

## Inspect the app manifest

[Read the manifest from a project directory](cli/app.md#inspect-the-app-manifest).

## Run a local activity

[Run an activity immediately or submit it for a worker](cli/activities.md#run-a-local-activity).

## Serve local MCP tools

[Package a tool server and connect a client](cli/mcp.md#serve-local-mcp-tools).

## Start a durable workflow

[Start work from source or a packaged application](cli/workflows.md#start-a-durable-workflow).

### Run a schedule now

[Start or join a scheduled run](cli/workflows.md#run-a-schedule-now).

### Limit one workflow activity

[Set an attempt deadline and inspect expiry](cli/workflows.md#limit-one-workflow-activity).

## Run a packaged workflow in the foreground

[Run by name, interrupt and resume](cli/workflows.md#run-a-packaged-workflow-in-the-foreground).

## Deliver the current workflow signal

[Send a signal, interpret a rejection and retry a lost reply](cli/signals.md#deliver-the-current-workflow-signal).

## Run a local resident

[Start the worker and understand shutdown](cli/resident.md#run-a-local-resident).

### Pause, drain and switch revisions

[Close admission and hand off to another revision](cli/resident.md#pause-drain-and-switch-revisions).

### Supervise one packaged worker

[Enroll a supervisor and recover a stopped coordinator](cli/resident.md#supervise-one-packaged-worker).

### Bind a macOS login worker

[Set up a LaunchAgent](cli/resident.md#bind-a-macos-login-worker).

## Manage a Linux service

[Install, update, roll back or remove a systemd user service](cli/service.md#manage-a-linux-service).

## Inspect runs and output

[List runs, inspect attempts and disclose logs or results](cli/inspection.md#inspect-runs-and-output).

[Recover, reconcile or cancel a run](cli/recovery.md).

## Retire an unknown workflow outcome

[Record a decision when no transcript is available](cli/recovery.md#retire-an-unknown-workflow-outcome).

## Reconcile an uncertain effect

[Reconcile an effect or authorize its successor](cli/effects.md#reconcile-an-uncertain-effect).

## Package the app

[Build a portable executable and read the package receipt](cli/package.md#package-the-app).

### Prepare package inputs

[Check declared files, packages and host helpers](cli/package.md#prepare-package-inputs).

### Reset-era migration summary

[Migrate commands, targets and storage](cli/package.md#reset-era-migration-summary).

## Try the experimental deployment lifecycle

[Preview, apply and manage a deployment](cli/deployment.md#try-the-experimental-deployment-lifecycle).

[Check deployment status](cli/deployment-status.md).

### Confirm cloud data loss

[Check the incarnation and confirm destruction](cli/deployment.md#confirm-cloud-data-loss).

## Manifest and packaging limits

[Check feature, dependency and platform limits](cli/package.md#manifest-and-packaging-limits).
