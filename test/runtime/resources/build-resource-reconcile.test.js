/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { once } from 'node:events';

import BuildResource from '../../../src/core/resources/builds/build-resource.js';
import BuildResourceGroup from '../../../src/core/resources/builds/build-resource-group.js';
import FunctionResource from '../../../src/core/resources/builds/function-resource.js';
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
    // Waiting steps give up at once instead of spending their own retries.
    for (const { resource, attempt } of [signature, publish]) {
      expect(attempt).not.toHaveBeenCalled();
      expect(resource._reconcileErrors).toEqual([]);
    }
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

  it('waits for every step, then reports the first failure and not the first member', async () => {
    jest.spyOn(console, 'trace').mockImplementation(() => {});
    const failure = new Error('cannot save status');
    const build = step('build', () => {});
    build.resource._pre_reconcile = async () => {
      throw failure;
    };
    const download = step('download', () => {
      throw new Error('download failed later');
    });
    const copy = step('copy', async () => {
      await new Promise((resolve) => setImmediate(resolve));
    });

    await expect(
      group(download.resource, build.resource, copy.resource).reconcile(),
    ).rejects.toBe(failure);
    expect(download.attempt).toHaveBeenCalledTimes(3);
    expect(copy.resource.isStable()).toBe(true);
  });

  it('leaves no install running after an activity fails to compile', async () => {
    jest.spyOn(console, 'trace').mockImplementation(() => {});
    const failure = new Error('bad source');
    const activity = new FunctionResource({
      name: 'work',
      properties: {
        functionName: 'work',
        entrypoint: { path: '/app/work.js', export: 'work' },
        buildTarget: {
          nodeVersion: '24.13.1',
          platform: 'darwin',
          architecture: 'arm64',
        },
        external: [{ name: 'some-package', version: '1.0.0' }],
      },
    });
    activity._MAX_RETRIES = 3;
    activity._MAX_RETRY_TIMEOUT_SECONDS = 0;
    /** @type {(value?: unknown) => void} */
    let finishInstalls = () => {};
    const slowNetwork = new Promise((resolve) => {
      finishInstalls = resolve;
    });
    let installing = 0;
    jest.spyOn(activity, 'esbuild').mockRejectedValue(failure);
    jest.spyOn(activity, 'bundleExternals').mockImplementation(async () => {
      installing++;
      await slowNetwork;
      installing--;
      return { externalsTar: '', receipt: null };
    });

    try {
      await expect(group(activity).reconcile()).rejects.toBe(failure);
      expect(installing).toBe(0);
    } finally {
      finishInstalls();
    }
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
    // Look at the dependency after its first failure, before it recovers.
    signature.resource._pre_reconcile = async () => {
      await once(
        build.resource.getEmitter(),
        Reconcilable.Events.WHARFIE_ERROR,
      );
    };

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
