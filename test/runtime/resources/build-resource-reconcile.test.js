/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { afterEach, describe, expect, it, jest } from '@jest/globals';

import BuildResource from '../../../src/core/resources/builds/build-resource.js';
import BuildResourceGroup from '../../../src/core/resources/builds/build-resource-group.js';
import Reconcilable from '../../../src/core/resources/reconcilable.js';

class DelayedBuildResource extends BuildResource {
  constructor() {
    super({
      name: 'delayed-build-resource',
      properties: {},
    });
    this.finished = false;
  }

  async _reconcile() {
    await new Promise((resolve) => setTimeout(resolve, 25));
    this.finished = true;
  }

  async _destroy() {}
}

class DelayedBuildResourceGroup extends BuildResourceGroup {
  constructor() {
    super({
      name: 'delayed-build-group',
      properties: {},
    });
    this.finished = false;
  }

  async _reconcile() {
    await new Promise((resolve) => setTimeout(resolve, 25));
    this.finished = true;
  }

  async _destroy() {}
}

/**
 * A build step with its own work and quick retries.
 * @param {string} name - Step name.
 * @param {() => Promise<void> | void} work - One attempt.
 * @param {BuildResource[]} [dependsOn] - Steps it waits for.
 */
function step(name, work, dependsOn = []) {
  const resource = new BuildResource({ name, dependsOn, properties: {} });
  resource._MAX_RETRIES = 3;
  resource._MAX_RETRY_TIMEOUT_SECONDS = 0;
  const attempt = jest.fn(async () => await work());
  resource._reconcile = attempt;
  return { resource, attempt };
}

/** @param {BuildResource[]} resources - Steps, in start order. */
function group(...resources) {
  return new BuildResourceGroup({
    name: 'steps',
    properties: {},
    resources: Object.fromEntries(
      resources.map((resource) => [resource.name, resource]),
    ),
  });
}

describe('build steps that fail for good', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('settles every step and reports the original error without repeating its retries', async () => {
    jest.spyOn(console, 'trace').mockImplementation(() => {});
    const failure = new Error('bad source');
    const build = step('build', () => {
      throw failure;
    });
    const signature = step('signature', () => {}, [build.resource]);
    const publish = step('publish', () => {}, [signature.resource]);
    const steps = [publish, signature, build].map(({ resource }) => resource);
    const runs = steps.map((resource) => jest.spyOn(resource, 'reconcile'));

    await expect(group(...steps).reconcile()).rejects.toBe(failure);

    // A step still waiting here would keep the process alive.
    for (const run of runs) {
      expect(run).toHaveBeenCalledTimes(1);
      await expect(run.mock.results[0].value).rejects.toBe(failure);
    }
    expect(build.attempt).toHaveBeenCalledTimes(3);
    expect(signature.attempt).not.toHaveBeenCalled();
    expect(publish.attempt).not.toHaveBeenCalled();
  });

  it('releases waiting steps when a dependency fails before its first attempt', async () => {
    jest.spyOn(console, 'trace').mockImplementation(() => {});
    const failure = new Error('cannot save status');
    const build = step('build', () => {});
    build.resource._pre_reconcile = async () => {
      throw failure;
    };
    const signature = step('signature', () => {}, [build.resource]);

    await expect(
      group(signature.resource, build.resource).reconcile(),
    ).rejects.toBe(failure);
    expect(build.attempt).not.toHaveBeenCalled();
    expect(signature.attempt).not.toHaveBeenCalled();
  });

  it('lets running steps finish before reporting a failure', async () => {
    jest.spyOn(console, 'trace').mockImplementation(() => {});
    const failure = new Error('bad source');
    const build = step('build', () => {
      throw failure;
    });
    const download = step('download', async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    await expect(
      group(build.resource, download.resource).reconcile(),
    ).rejects.toBe(failure);
    expect(download.resource.isStable()).toBe(true);
  });

  it('still waits for a dependency that recovers on a retry', async () => {
    jest.spyOn(console, 'trace').mockImplementation(() => {});
    let failures = 1;
    const build = step('build', () => {
      if (failures-- > 0) throw new Error('try again');
    });
    const signature = step(
      'signature',
      () => expect(build.resource.isStable()).toBe(true),
      [build.resource],
    );

    await group(signature.resource, build.resource).reconcile();
    expect(build.attempt).toHaveBeenCalledTimes(2);
    expect(signature.attempt).toHaveBeenCalledTimes(1);
  });

  it('runs every step again after the cause is fixed', async () => {
    jest.spyOn(console, 'trace').mockImplementation(() => {});
    let broken = true;
    const build = step('build', () => {
      if (broken) throw new Error('bad source');
    });
    const signature = step('signature', () => {}, [build.resource]);
    const steps = group(signature.resource, build.resource);

    await expect(steps.reconcile()).rejects.toThrow('bad source');
    broken = false;
    await steps.reconcile();
    expect(steps.isStable()).toBe(true);
    expect(signature.attempt).toHaveBeenCalledTimes(1);
  });
});

describe('build resource reconcile lifecycle', () => {
  it('awaits BuildResource.reconcile until the resource is stable', async () => {
    const resource = new DelayedBuildResource();

    await resource.reconcile();

    expect(resource.finished).toBe(true);
    expect(resource.status).toBe(Reconcilable.Status.STABLE);
  });

  it('awaits BuildResourceGroup.reconcile until the resource is stable', async () => {
    const resource = new DelayedBuildResourceGroup();

    await resource.reconcile();

    expect(resource.finished).toBe(true);
    expect(resource.status).toBe(Reconcilable.Status.STABLE);
  });
});
