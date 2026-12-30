/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { createCanonicalJsonSha256Id } from '../../src/core/runtime/content-id.js';
import {
  SCHEDULE_DEFINITIONS_MAX_BYTES,
  SCHEDULE_INPUT_MAX_BYTES,
  SCHEDULE_MAX_DEFINITIONS,
  SCHEDULE_OCCURRENCE_MAX_SCAN_MINUTES,
  findDueScheduleOccurrences,
  nearbyScheduleMinute,
  validateScheduleDefinition,
  validateScheduleDefinitions,
  validateUtcCronExpression,
} from '../../src/core/runtime/schedule-definition.js';

const MINUTE_MS = 60 * 1000;

function schedule(overrides = {}) {
  return {
    cron: '* * * * *',
    workflow: 'refresh-cache',
    input: { region: 'us-east-1' },
    missed: 'latest',
    overlap: 'allow',
    ...overrides,
  };
}

function occurrenceOptions(overrides = {}) {
  return {
    afterExclusiveMs: 0,
    throughInclusiveMs: 2 * MINUTE_MS,
    minuteScanLimit: 10,
    ...overrides,
  };
}

describe('static schedule definition codec', () => {
  it('preserves the Rust full-wake policy and its identity', () => {
    const base = schedule({
      workflow: 'report',
      input: null,
      overlap: 'coalesce',
    });
    /** @param {unknown} value */
    const policy = (value) =>
      createCanonicalJsonSha256Id({
        prefix: 'wap1',
        domain: 'wharfie:local-schedule-policy:v1',
        value: validateScheduleDefinition(value),
      });
    expect(policy(base)).toBe(
      'wap1__nAr6CE6rUeZzM3D8efB-IbKGAZFW8dmMt_NvawbVA4',
    );
    expect(policy({ ...base, waitForFullWake: true })).toBe(
      'wap1_7cqwveKbvqOCzJ1YI2pnJVtEYWznDd6w5WmGYUzIWsk',
    );
    for (const waitForFullWake of [false, 'true', 1, null]) {
      expect(() => policy({ ...base, waitForFullWake })).toThrow(
        /waitForFullWake/,
      );
    }
    expect(() => policy(schedule({ waitForFullWake: true }))).toThrow(
      /coalesce/,
    );
  });

  it('requires explicit login coalescing and preserves the default definition', () => {
    expect(validateScheduleDefinition(schedule())).not.toHaveProperty(
      'runAtLogin',
    );
    expect(() =>
      validateScheduleDefinition(schedule({ runAtLogin: true })),
    ).toThrow(/coalesce/);
    for (const runAtLogin of [false, 'true', 1, null]) {
      expect(() =>
        validateScheduleDefinition(
          schedule({ runAtLogin, overlap: 'coalesce' }),
        ),
      ).toThrow(/runAtLogin/);
    }
    const login = schedule({
      runAtLogin: true,
      overlap: 'coalesce',
      timeZone: 'Pacific/Auckland',
    });
    expect(validateScheduleDefinition(login)).toEqual(login);
  });

  it('normalizes canonical map order and clones static workflow inputs', () => {
    const input = { region: 'us-east-1', shards: [1, 2] };
    const definitions = {
      'z-nightly': schedule({
        cron: '0 0 * * *',
        workflow: 'nightly-backup',
      }),
      'a-refresh': schedule({ input }),
    };

    const normalized = validateScheduleDefinitions(definitions);

    expect(Object.keys(normalized)).toEqual(['a-refresh', 'z-nightly']);
    expect(normalized).toEqual(definitions);
    expect(normalized).not.toBe(definitions);
    expect(normalized['a-refresh'].input).not.toBe(input);
    input.region = 'mutated';
    expect(normalized['a-refresh'].input).toEqual({
      region: 'us-east-1',
      shards: [1, 2],
    });
  });

  it.each([
    '* * * * *',
    '0 0 * * *',
    '0,15,30,45 0,12 1,15,31 1,6,12 0,6',
    '0 0 29 2 *',
  ])('accepts canonical UTC cron expression %s', (cron) => {
    expect(validateUtcCronExpression(cron)).toBe(cron);
  });

  it.each([
    ['non-string input', 1, /canonical UTC cron string/i],
    ['too few fields', '* * * *', /exactly five fields/i],
    ['too many fields', '* * * * * *', /exactly five fields/i],
    ['multiple spaces', '*  * * * *', /exactly five fields/i],
    ['tabs', '*\t* * * *', /exactly five fields/i],
    ['leading zero', '01 * * * *', /canonical decimal integers/i],
    ['range', '0-5 * * * *', /canonical decimal integers/i],
    ['step', '*/5 * * * *', /canonical decimal integers/i],
    ['alias', 'midnight * * * *', /canonical decimal integers/i],
    ['minute above range', '60 * * * *', /between 0 and 59/i],
    ['hour above range', '0 24 * * *', /between 0 and 23/i],
    ['zero day of month', '0 0 0 * *', /between 1 and 31/i],
    ['zero month', '0 0 * 0 *', /between 1 and 12/i],
    ['Sunday alias 7', '0 0 * * 7', /between 0 and 6/i],
    ['duplicate value', '0,0 * * * *', /without duplicates/i],
    ['descending values', '15,0 * * * *', /strictly ascending/i],
    [
      'full day-of-week domain',
      '0 0 * * 0,1,2,3,4,5,6',
      /use '\*' instead of listing its complete domain/i,
    ],
    [
      'unreachable February day',
      '0 0 29,30 2 *',
      /day-of-month value 30 can never occur/i,
    ],
    [
      'unreachable thirty-first',
      '0 0 31 4,6,9,11 *',
      /day-of-month value 31 can never occur/i,
    ],
  ])('rejects %s', (_name, cron, expected) => {
    expect(() => validateUtcCronExpression(cron)).toThrow(expected);
  });

  it('requires the wildcard spelling for every complete numeric domain', () => {
    const everyMinute = Array.from({ length: 60 }, (_, index) => index).join(
      ',',
    );
    expect(() => validateUtcCronExpression(`${everyMinute} * * * *`)).toThrow(
      /minute must use '\*'/i,
    );
  });

  it.each([
    [
      'missing definition fields',
      {
        cron: '* * * * *',
        workflow: 'refresh-cache',
        input: {},
        missed: 'latest',
      },
      /must contain exactly cron, workflow, input, missed, overlap/i,
    ],
    [
      'unknown definition fields',
      { ...schedule(), timezone: 'UTC' },
      /must contain exactly cron, workflow, input, missed, overlap/i,
    ],
    [
      'non-logical workflow ID',
      schedule({ workflow: 'Refresh_Cache' }),
      /workflow must be a canonical logical ID/i,
    ],
    [
      'unsupported missed policy',
      schedule({ missed: 'all' }),
      /missed must be 'latest'/i,
    ],
    [
      'unsupported overlap policy',
      schedule({ overlap: 'skip' }),
      /overlap must be 'allow'/i,
    ],
    [
      'non-JSON input',
      schedule({ input: undefined }),
      /unsupported undefined value/i,
    ],
  ])('rejects %s', (_name, definition, expected) => {
    expect(() => validateScheduleDefinition(definition)).toThrow(expected);
  });

  it('enforces independent static-input and whole-map byte bounds', () => {
    expect(() =>
      validateScheduleDefinition(
        schedule({ input: 'x'.repeat(SCHEDULE_INPUT_MAX_BYTES) }),
      ),
    ).toThrow(`must not exceed ${SCHEDULE_INPUT_MAX_BYTES} bytes`);

    const largeDefinitions = Object.fromEntries(
      Array.from({ length: 5 }, (_, index) => [
        `schedule-${index}`,
        schedule({ input: 'x'.repeat(220 * 1024) }),
      ]),
    );
    expect(() => validateScheduleDefinitions(largeDefinitions)).toThrow(
      `must not exceed ${SCHEDULE_DEFINITIONS_MAX_BYTES} bytes`,
    );
  });

  it('rejects empty or non-logical schedule map keys', () => {
    expect(() => validateScheduleDefinitions({})).toThrow(
      /must not be empty when provided/i,
    );
    expect(() =>
      validateScheduleDefinitions({
        Not_Canonical: schedule(),
      }),
    ).toThrow(/canonical logical ID/i);
  });

  it('bounds the number of independently reconciled schedules', () => {
    expect(() =>
      validateScheduleDefinitions(
        Object.fromEntries(
          Array.from({ length: SCHEDULE_MAX_DEFINITIONS + 1 }, (_, index) => [
            `schedule-${index}`,
            schedule(),
          ]),
        ),
      ),
    ).toThrow(`at most ${SCHEDULE_MAX_DEFINITIONS} schedules`);
  });
});

describe('pinned local schedule calendars', () => {
  /** @param {string} cron @param {string} [timeZone] */
  function local(cron, timeZone = 'America/New_York') {
    return validateScheduleDefinition(schedule({ cron, timeZone }));
  }
  /** @param {ReturnType<typeof local>} definition @param {string} start @param {string} end */
  function between(definition, start, end) {
    return findDueScheduleOccurrences(definition, {
      afterExclusiveMs: Date.parse(start),
      throughInclusiveMs: Date.parse(end),
      minuteScanLimit: SCHEDULE_OCCURRENCE_MAX_SCAN_MINUTES,
    });
  }

  it('keeps UTC defaults byte-compatible and rejects ambiguous or host-dependent calendars', () => {
    expect(validateScheduleDefinition(schedule())).toEqual(schedule());
    expect(local('8 7 * * *').timeZone).toBe('America/New_York');
    for (const invalid of [
      'local',
      'EST',
      '+01:00',
      'America/Somewhere',
      'america/new_york',
      ' America/New_York',
      'US/Eastern',
      null,
      1,
    ]) {
      expect(() =>
        validateScheduleDefinition(schedule({ timeZone: invalid })),
      ).toThrow(/timeZone/);
    }
  });

  it('evaluates weekly and daily wall times in the selected zone regardless of host TZ', () => {
    const weekly = local('15 3 * * 0');
    expect(
      nearbyScheduleMinute(weekly, Date.parse('2026-03-01T08:16Z'), 1),
    ).toBe(Date.parse('2026-03-08T07:15Z'));
    const daily = between(
      local('8 7 * * *'),
      '2026-10-30T00:00Z',
      '2026-11-01T13:00Z',
    );
    expect(daily).toMatchObject({
      occurrences: [Date.parse('2026-11-01T12:08Z')],
      skipped: {
        count: 2,
        firstScheduledAtMs: Date.parse('2026-10-30T11:08Z'),
        lastScheduledAtMs: Date.parse('2026-10-31T11:08Z'),
      },
    });
    const midnight = local('0 0 1 1 *', 'Pacific/Auckland');
    expect(
      nearbyScheduleMinute(midnight, Date.parse('2025-12-31T10:58Z'), 1),
    ).toBe(Date.parse('2025-12-31T11:00Z'));
  });

  it('selects only the first side of a fold even after restart inside the repeated hour', () => {
    const folded = local('30 1 * * *');
    const first = Date.parse('2026-11-01T05:30Z');
    expect(
      between(folded, '2026-11-01T04:00Z', '2026-11-01T07:00Z'),
    ).toMatchObject({ occurrences: [first], skipped: null });
    expect(
      between(folded, '2026-11-01T06:29Z', '2026-11-01T06:31Z').occurrences,
    ).toEqual([]);
    expect(
      nearbyScheduleMinute(folded, Date.parse('2026-11-01T06:30Z'), -1),
    ).toBe(first);
    expect(nearbyScheduleMinute(folded, first + MINUTE_MS, 1)).toBe(
      Date.parse('2026-11-02T06:30Z'),
    );
  });

  it('maps a gap to the first valid minute, merging coincident matches under one occurrence ID', () => {
    const gap = local('15 2 * * 0');
    const firstValid = Date.parse('2026-03-08T07:00Z');
    expect(
      between(gap, '2026-03-08T06:59Z', '2026-03-08T07:00Z').occurrences,
    ).toEqual([firstValid]);
    expect(nearbyScheduleMinute(gap, firstValid, -1, 1)).toBe(firstValid);
    expect(
      between(
        local('0,15,45 2,3 * * *'),
        '2026-03-08T06:59Z',
        '2026-03-08T07:00Z',
      ),
    ).toMatchObject({ occurrences: [firstValid], skipped: null });
    expect(
      between(gap, '2026-03-08T07:00Z', '2026-03-08T08:00Z').occurrences,
    ).toEqual([]);
  });

  it('handles a half-hour transition, a whole skipped day and a European fold', () => {
    expect(
      between(
        local('15 2 * * *', 'Australia/Lord_Howe'),
        '2026-10-03T15:29Z',
        '2026-10-03T16:00Z',
      ).occurrences,
    ).toEqual([Date.parse('2026-10-03T15:30Z')]);
    expect(
      between(
        local('30 12 30 12 *', 'Pacific/Apia'),
        '2011-12-30T09:59Z',
        '2011-12-30T10:00Z',
      ).occurrences,
    ).toEqual([Date.parse('2011-12-30T10:00Z')]);
    const fold = local('30 2 * * *', 'Europe/Berlin');
    expect(
      between(fold, '2026-10-24T23:00Z', '2026-10-25T02:00Z'),
    ).toMatchObject({
      occurrences: [Date.parse('2026-10-25T00:30Z')],
      skipped: null,
    });
  });
});

describe('bounded UTC schedule occurrence evaluation', () => {
  it('uses an exclusive lower boundary and inclusive upper boundary', () => {
    expect(
      findDueScheduleOccurrences(
        schedule(),
        occurrenceOptions({
          afterExclusiveMs: MINUTE_MS,
          throughInclusiveMs: 3 * MINUTE_MS,
        }),
      ),
    ).toEqual({
      occurrences: [3 * MINUTE_MS],
      skipped: {
        count: 1,
        firstScheduledAtMs: 2 * MINUTE_MS,
        lastScheduledAtMs: 2 * MINUTE_MS,
      },
      scannedMinuteCount: 2,
    });

    expect(
      findDueScheduleOccurrences(
        schedule(),
        occurrenceOptions({
          afterExclusiveMs: 1,
          throughInclusiveMs: MINUTE_MS - 1,
        }),
      ),
    ).toEqual({
      occurrences: [],
      skipped: null,
      scannedMinuteCount: 0,
    });
  });

  it('returns only the newest due minute and the exact skipped due range', () => {
    const result = findDueScheduleOccurrences(
      schedule(),
      occurrenceOptions({
        afterExclusiveMs: 30 * 1000,
        throughInclusiveMs: 3 * MINUTE_MS + 999,
      }),
    );

    expect(result).toEqual({
      occurrences: [3 * MINUTE_MS],
      skipped: {
        count: 2,
        firstScheduledAtMs: MINUTE_MS,
        lastScheduledAtMs: 2 * MINUTE_MS,
      },
      scannedMinuteCount: 3,
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.occurrences)).toBe(true);
    expect(Object.isFrozen(result.skipped)).toBe(true);
  });

  it('matches only UTC calendar fields and treats restricted DOM/DOW as OR', () => {
    const mondayInFebruary = Date.UTC(2024, 1, 5, 12, 30);
    expect(
      findDueScheduleOccurrences(
        schedule({ cron: '30 12 29 2 1' }),
        occurrenceOptions({
          afterExclusiveMs: mondayInFebruary - 1,
          throughInclusiveMs: mondayInFebruary,
          minuteScanLimit: 1,
        }),
      ),
    ).toEqual({
      occurrences: [mondayInFebruary],
      skipped: null,
      scannedMinuteCount: 1,
    });

    const leapDay = Date.UTC(2024, 1, 29, 0, 0);
    expect(
      findDueScheduleOccurrences(
        schedule({ cron: '0 0 29 2 *' }),
        occurrenceOptions({
          afterExclusiveMs: leapDay - 1,
          throughInclusiveMs: leapDay,
          minuteScanLimit: 1,
        }),
      ).occurrences,
    ).toEqual([leapDay]);
  });

  it('reports a complete bounded scan even when no minute is due', () => {
    const julyMinute = Date.UTC(2024, 6, 1, 0, 0);
    expect(
      findDueScheduleOccurrences(
        schedule({ cron: '0 0 1 1 *' }),
        occurrenceOptions({
          afterExclusiveMs: julyMinute - 1,
          throughInclusiveMs: julyMinute + 2 * MINUTE_MS,
          minuteScanLimit: 3,
        }),
      ),
    ).toEqual({
      occurrences: [],
      skipped: null,
      scannedMinuteCount: 3,
    });
  });

  it('rejects an over-limit window before scanning it', () => {
    expect(() =>
      findDueScheduleOccurrences(
        schedule(),
        occurrenceOptions({
          throughInclusiveMs: 3 * MINUTE_MS,
          minuteScanLimit: 2,
        }),
      ),
    ).toThrow(/contains 3 UTC minute boundaries, exceeding minuteScanLimit 2/i);
  });

  it.each([
    [
      'a non-integer lower boundary',
      occurrenceOptions({ afterExclusiveMs: 0.5 }),
      /afterExclusiveMs must be a nonnegative safe integer/i,
    ],
    [
      'a string upper boundary',
      occurrenceOptions({ throughInclusiveMs: '60000' }),
      /throughInclusiveMs must be a nonnegative safe integer/i,
    ],
    [
      'reversed boundaries',
      occurrenceOptions({
        afterExclusiveMs: MINUTE_MS,
        throughInclusiveMs: 0,
      }),
      /must be greater than or equal to afterExclusiveMs/i,
    ],
    [
      'a zero caller limit',
      occurrenceOptions({ minuteScanLimit: 0 }),
      /minuteScanLimit must be a positive safe integer/i,
    ],
    [
      'a caller limit above the hard cap',
      occurrenceOptions({
        minuteScanLimit: SCHEDULE_OCCURRENCE_MAX_SCAN_MINUTES + 1,
      }),
      new RegExp(
        `no greater than ${SCHEDULE_OCCURRENCE_MAX_SCAN_MINUTES}`,
        'i',
      ),
    ],
    [
      'unknown options',
      { ...occurrenceOptions(), timezone: 'UTC' },
      /must contain exactly afterExclusiveMs, throughInclusiveMs, minuteScanLimit/i,
    ],
  ])('rejects %s', (_name, options, expected) => {
    expect(() => findDueScheduleOccurrences(schedule(), options)).toThrow(
      expected,
    );
  });
});
