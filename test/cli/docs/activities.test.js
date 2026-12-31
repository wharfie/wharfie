import { describe, expect, it } from '@jest/globals';
import { checkExamples, cliExamples, exampleWords } from './commands.js';

describe('docs command surface', () => {
  it('preserves quoted JSON while expanding optional command arguments', async () => {
    const input = '{"names":["Ada Lovelace","a | b > c"]}';
    const line = `wharfie app run greet --input '${input}' [--dir ./app]`;
    expect(exampleWords(line).slice(-4)).toEqual([
      '--input',
      input,
      '--dir',
      './app',
    ]);
    await checkExamples(`\`\`\`sh\n${line}\n\`\`\``);
    await expect(
      checkExamples(`\`\`\`sh\n${line} extra\n\`\`\``),
    ).rejects.toThrow('Invalid guide command');
  });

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
