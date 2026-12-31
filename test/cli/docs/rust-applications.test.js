import { describe, expect, it } from '@jest/globals';
import { readDoc, readLeaf } from './guides.js';

describe('Rust guide examples', () => {
  it('keeps the program, manifest and login fixture in consumer.py order', async () => {
    const guide = await readDoc('docs/guides/rust-applications.md');
    const program = guide.split('```rust\n')[1].split('```')[0];
    const [, manifest, triggers] = guide.split('```json\n');
    const app = JSON.parse(manifest.split('```')[0]);
    const optional = JSON.parse(triggers.split('```')[0]);
    expect(program).toContain(
      'wharfie_resident::run(app, include_str!("app.json"))',
    );
    expect(app.app.id).toBe('count-words');
    const workflow = app.cli.durable.workflow;
    const activity = app.workflows[workflow].steps[0].activity;
    expect(program).toContain(`.activity("${activity}", count)`);
    expect(optional.schedules.morning).toMatchObject({
      workflow,
      overlap: 'coalesce',
    });
    expect(optional.webhooks.count.workflow).toBe(workflow);
    const delivery = await readLeaf('rust/triggers.md');
    expect(delivery).toContain('WHARFIE_WEBHOOK_TOKEN_COUNT');
    expect(delivery).toContain('http://127.0.0.1:8080/hooks/count');
    expect(delivery).toContain('"waitForFullWake": true');
  });

  it('pairs activity settings with worker environment diagnostics', async () => {
    const settings = await readLeaf('rust/settings.md');
    const example = JSON.parse(settings.split('```json\n')[1].split('```')[0]);
    expect(example.environment.secret).toEqual(['MYAPP_TOKEN']);
    expect(settings).toContain(
      '"$app" wharfie doctor --environment-only --json',
    );
    expect(settings).toContain('"$app" wharfie tools login example');
  });

  it('hands off only after pausing the current revision and checking blockers', async () => {
    const upgrade = await readLeaf('rust/upgrade.md');
    expect(upgrade).toMatch(
      /"\$app" wharfie admission pause --if-version VERSION[\s\S]+quiescence\.readyForHandoff: true[\s\S]+"\$next" wharfie admission handoff --from-revision PAUSED_REVISION --if-version PAUSED_VERSION/u,
    );
    expect(upgrade).toContain(
      'service install --reset-schedule morning nightly',
    );
  });

  it('connects the MCP client to the opt-in host and scopes usage to newer builds', async () => {
    const mcp = await readLeaf('rust/mcp.md');
    const client = JSON.parse(mcp.split('```json\n')[1].split('```')[0]);
    expect(client.mcpServers.greetings.args).toEqual(['wharfie', 'mcp']);
    expect(mcp).toContain('--features mcp --example mcp-greetings');
    expect(mcp).toMatch(/## Measure calls locally\s+\*\*Not in v0\.0\.20\./u);
    expect(mcp).toMatch(/## Inspect local MCP usage\s+\*\*Not in v0\.0\.20\./u);
    expect(mcp).toContain('WHARFIE_USAGE=1');
    expect(mcp).toContain('"$app" wharfie usage --since 7d --json');
    expect(mcp).toContain('"$app" wharfie inspect --name "$idempotencyKey"');
  });

  it('keeps the external Git checks separate from the published preview', async () => {
    const runbook = await readDoc('docs/guides/preview-release.md');
    expect(runbook).toContain('## Check the 0.0.21 candidate');
    expect(runbook).toContain('v0.0.20 remains the published preview');
    expect(runbook).toContain(
      'python3 -B sdk/rust/tests/git_consumers_test.py',
    );
    const check = 'python3 -B sdk/rust/tests/git_consumers.py';
    expect(runbook).toContain(`${check}\n`);
    expect(runbook).toContain(`${check} --public-rev "$commit"\n`);
    expect(runbook).toContain(`${check} --public-rev "$commit" --tag v0.0.21`);
    expect(runbook).toContain('rust/mcp.md#inspect-local-mcp-usage');
    expect(runbook).toContain(
      'rust/health.md#find-a-schedule-that-keeps-failing',
    );
  });
});
