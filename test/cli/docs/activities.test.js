import { describe, expect, it } from '@jest/globals';
import { cliExamples } from './commands.js';

describe('docs command surface', () => {
  it('documents working source and packaged commands in the CLI reference', async () => {
    const app = await cliExamples('app');
    expect(app.page).toContain('wharfie.app.js');
    expect(app.commands).toContain('wharfie app manifest ./path/to/app');

    const activities = await cliExamples('activities');
    expect(activities.commands).toContain(
      `wharfie app run <activity-id> --dir ./path/to/app --input '{"who":"cli-user"}'`,
    );
    expect(activities.commands).toContain(
      'wharfie ops run --activity <activity-id> --dir ./path/to/app',
    );
    expect(activities.commands).toContain(
      'wharfie ops submit --activity <activity-id> --dir ./path/to/app',
    );
    expect(activities.commands).toContain('--idempotency-key <stable-key>');
    expect(activities.page).toContain('append-only run → invocation → attempt');

    const resident = await cliExamples('resident');
    expect(resident.commands).toContain(
      'wharfie ops worker --dir ./path/to/app',
    );
    expect(resident.commands).toContain(
      '<app> wharfie submit --activity <activity-id>',
    );
    expect(resident.commands).toContain('<app> wharfie worker');
    expect(resident.commands).toContain(
      '<candidate> wharfie admission handoff --from-revision <pausedRevisionId> --if-version <version> --json',
    );
  });
});
