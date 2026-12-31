import { describe, expect, it, jest } from '@jest/globals';
import {
  AwsIamEvidenceConflictError,
  AwsIamEvidenceTransientError,
  AwsIamEvidenceUnknownError,
} from '../../../quarantine/aws-controller/src/deployment-aws-iam-evidence.js';
import { createAwsIamReadPolicy } from '../../../quarantine/aws-controller/src/deployment-aws-iam-retry.js';
import { captureIamRetries } from './fixtures/iam-retries.js';

describe('AWS identity propagation windows', () => {
  it('counts the first read, caps backoff at 30s and never sleeps after the limit', async () => {
    const read = createAwsIamReadPolicy(
      { maxAttempts: 10 },
      'runtime-role',
      'test',
    );
    const sample = jest.fn(async () => null);
    jest.useFakeTimers();
    try {
      const start = Date.now();
      const result = read('observe', sample, () => true);
      await jest.runAllTimersAsync();
      await expect(result).resolves.toEqual({ value: null, clean: true });
      expect(sample).toHaveBeenCalledTimes(10);
      expect(Date.now() - start).toBe(180_000);
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not turn unreadable samples into clean absence or leak raw failures', async () => {
    const waitForRetry = jest.fn();
    const read = createAwsIamReadPolicy(
      { waitForRetry },
      'runtime-role',
      'test',
    );
    const sample = jest
      .fn(async () => null)
      .mockRejectedValueOnce(
        Object.assign(new AwsIamEvidenceUnknownError(), {
          message: 'synthetic-secret',
        }),
      )
      .mockRejectedValueOnce(new AwsIamEvidenceTransientError());
    const events = await captureIamRetries(async () => {
      await expect(read('observe', sample, () => true)).resolves.toEqual({
        value: null,
        clean: false,
      });
    });
    expect(waitForRetry.mock.calls).toEqual([[1], [2]]);
    const base = {
      resourceKey: 'runtime-role',
      phase: 'observe',
      maxAttempts: 3,
    };
    expect(events).toEqual([
      {
        ...base,
        attempt: 1,
        reason: 'unknown',
        outcome: 'retry',
        delayMs: 2000,
      },
      {
        ...base,
        attempt: 2,
        reason: 'transient',
        outcome: 'retry',
        delayMs: 4000,
      },
      { ...base, attempt: 3, reason: 'pending', outcome: 'limit', delayMs: 0 },
    ]);
    expect(events.every(Object.isFrozen)).toBe(true);
  });

  it('stops on contradiction and sanitizes wait failure without another read', async () => {
    const waitForRetry = jest.fn(async () => {
      throw new Error('synthetic-secret');
    });
    const read = createAwsIamReadPolicy(
      { waitForRetry },
      'runtime-identity',
      'test',
    );
    const sample = jest
      .fn(async () => null)
      .mockRejectedValueOnce(new AwsIamEvidenceConflictError());
    await expect(read('settle', sample, () => true)).rejects.toBeInstanceOf(
      AwsIamEvidenceConflictError,
    );
    expect(waitForRetry).not.toHaveBeenCalled();
    const events = await captureIamRetries(async () => {
      await expect(read('settle', sample, () => true)).rejects.toBeInstanceOf(
        AwsIamEvidenceUnknownError,
      );
    });
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ outcome: 'wait-failed', attempt: 1 });
    expect(JSON.stringify(events)).not.toContain('synthetic-secret');
    expect(sample).toHaveBeenCalledTimes(2);
  });
});
