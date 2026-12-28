/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { once } from 'node:events';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import BuildResource from '../../../src/core/resources/builds/build-resource.js';
import BuildResourceGroup from '../../../src/core/resources/builds/build-resource-group.js';
import CoreRuntimeDependenciesResource from '../../../src/core/resources/builds/core-runtime-dependencies.js';
import FunctionResource from '../../../src/core/resources/builds/function-resource.js';
import SeaBuild from '../../../src/core/resources/builds/sea-build.js';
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

  it.each(/** @type {const} */ (['reconcile', 'destroy']))(
    'waits only between %s attempts and reports the last error immediately',
    async (operation) => {
      jest.spyOn(console, 'trace').mockImplementation(() => {});
      const step = new Reconcilable({ name: 'fails' });
      step._MAX_RETRIES = 3;
      step._MAX_RETRY_TIMEOUT_SECONDS = 0;
      const failure = new Error('third failure');
      const attempt = jest
        .fn(async () => {})
        .mockRejectedValueOnce(new Error('first failure'))
        .mockRejectedValueOnce(new Error('second failure'))
        .mockRejectedValueOnce(failure);
      step._reconcile = step._destroy = attempt;
      const waits = jest.spyOn(globalThis, 'setTimeout');

      await expect(step[operation]()).rejects.toBe(failure);
      expect(attempt).toHaveBeenCalledTimes(3);
      expect(waits).toHaveBeenCalledTimes(2);
    },
  );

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

describe('private build output ownership', () => {
  /** @type {import('../../../src/core/runtime/build-target.js').BuildTarget} */
  const buildTarget = {
    nodeVersion: process.versions.node,
    platform: 'darwin',
    architecture: 'arm64',
  };
  const activity = (external = false) =>
    new FunctionResource({
      name: 'work',
      properties: {
        functionName: 'work',
        entrypoint: { path: '/app/work.js' },
        buildTarget,
        external: external ? [{ name: 'alpha', version: '1.0.0' }] : [],
      },
    });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each(['partial write', 'chmod', 'close'])(
    'cleans a failed %s before each retry and publishes only a complete asset',
    async (fault) => {
      const root = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'function-assets-'),
      );
      jest.replaceProperty(FunctionResource, 'TEMP_ASSET_PATH', root);
      jest.spyOn(console, 'trace').mockImplementation(() => {});
      const resource = activity();
      resource._MAX_RETRIES = 3;
      resource._MAX_RETRY_TIMEOUT_SECONDS = 0;
      jest.spyOn(resource, 'esbuild').mockResolvedValue('void 0;');
      const failure = new Error(fault);
      const open = fsp.open;
      let attempts = 0;
      jest.spyOn(fsp, 'open').mockImplementation(async (...args) => {
        if (path.dirname(String(args[0])) !== root) return open(...args);
        expect(await fsp.readdir(root)).toEqual([]);
        expect(resource.has('singleExecutableAssetPath')).toBe(false);
        expect(resource.has('singleExecutableAssetDigest')).toBe(false);
        const file = await open(...args);
        if (++attempts === 3) return file;
        if (fault === 'partial write') {
          file.writeFile = async () => {
            await file.write('partial');
            throw failure;
          };
        } else if (fault === 'chmod') {
          jest.spyOn(file, 'chmod').mockRejectedValue(failure);
        } else {
          const close = file.close.bind(file);
          file.close = async () => {
            await close();
            throw failure;
          };
        }
        return file;
      });

      try {
        await resource.reconcile();
        expect(resource._reconcileErrors).toEqual([failure, failure]);
        const asset = resource.get('singleExecutableAssetPath');
        expect(await fsp.readdir(root)).toEqual([path.basename(asset)]);
        expect((await fsp.stat(asset)).mode & 0o777).toBe(0o400);
        expect(JSON.parse(await fsp.readFile(asset, 'utf8')).activity).toBe(
          'work',
        );
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
  );

  it('preserves a replacement at the path of a partially written asset', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'function-assets-'));
    jest.replaceProperty(FunctionResource, 'TEMP_ASSET_PATH', root);
    const resource = activity();
    jest.spyOn(resource, 'esbuild').mockResolvedValue('void 0;');
    const open = fsp.open;
    const failure = new Error('ENOSPC');
    jest.spyOn(fsp, 'open').mockImplementationOnce(async (...args) => {
      const file = await open(...args);
      file.writeFile = async () => {
        await file.write('partial');
        await fsp.unlink(args[0]);
        await fsp.writeFile(args[0], 'replacement', { flag: 'wx' });
        throw failure;
      };
      return file;
    });
    try {
      await expect(resource._reconcile()).rejects.toBe(failure);
      expect(resource.has('singleExecutableAssetPath')).toBe(false);
      const [other] = await fsp.readdir(root);
      expect(await fsp.readFile(path.join(root, other), 'utf8')).toBe(
        'replacement',
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('leaves an asset created by another writer alone', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'function-assets-'));
    jest.replaceProperty(FunctionResource, 'TEMP_ASSET_PATH', root);
    const resource = activity();
    jest.spyOn(resource, 'esbuild').mockResolvedValue('void 0;');
    const open = fsp.open;
    jest.spyOn(fsp, 'open').mockImplementationOnce(async (...args) => {
      await fsp.writeFile(args[0], 'another writer');
      return open(...args);
    });
    try {
      await expect(resource._reconcile()).rejects.toMatchObject({
        code: 'EEXIST',
      });
      expect(resource.has('singleExecutableAssetPath')).toBe(false);
      const [other] = await fsp.readdir(root);
      expect(await fsp.readFile(path.join(root, other), 'utf8')).toBe(
        'another writer',
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it.each(['externals', 'core'])(
    'removes the private %s directory if its initial chmod fails',
    async (kind) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'build-'));
      jest.replaceProperty(FunctionResource, 'BUILD_DIR', root);
      jest.replaceProperty(CoreRuntimeDependenciesResource, 'BUILD_DIR', root);
      const failure = new Error('cannot set permissions');
      jest.spyOn(fsp, 'chmod').mockRejectedValueOnce(failure);
      try {
        const attempt =
          kind === 'externals'
            ? activity(true).bundleExternals()
            : new CoreRuntimeDependenciesResource({
                name: 'core',
                properties: { buildTarget },
              })._reconcile();
        await expect(attempt).rejects.toBe(failure);
        expect(await fsp.readdir(root)).toEqual([]);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe('which build errors are retried', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  // Fixed, so these tests do the same on every machine. Nothing here runs it.
  /** @type {import('../../../src/core/runtime/build-target.js').BuildTarget} */
  const target = {
    nodeVersion: process.versions.node,
    platform: 'linux',
    architecture: 'x64',
    libc: 'glibc',
  };

  /** @type {[string, (source: string) => FunctionResource | SeaBuild][]} */
  const compilers = [
    [
      'activity',
      (source) =>
        new FunctionResource({
          name: 'work',
          properties: {
            functionName: 'work',
            entrypoint: { path: source, export: 'work' },
            buildTarget: target,
          },
        }),
    ],
    [
      'executable',
      (source) =>
        new SeaBuild({
          name: 'app',
          properties: {
            ...target,
            entryCode: `import ${JSON.stringify(source)};`,
            resolveDir: path.dirname(source),
            nodeBinaryPath: process.execPath,
          },
        }),
    ],
  ];

  /** @param {FunctionResource | SeaBuild} resource - Step to run quickly. */
  function retryQuickly(resource) {
    jest.spyOn(console, 'trace').mockImplementation(() => {});
    resource._MAX_RETRIES = 3;
    resource._MAX_RETRY_TIMEOUT_SECONDS = 0;
    return resource;
  }

  it.each(
    compilers.flatMap(([kind, create]) => [
      /** @type {const} */ ([kind, 'has an error', create, 'await 1;']),
      /** @type {const} */ ([
        kind,
        'has an error and an unreadable import',
        create,
        "import './blocked.js'; await 1;",
      ]),
    ]),
  )(
    'compiles an %s once when its source %s',
    async (_kind, _problem, create, code) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wharfie-source-'));
      try {
        const source = path.join(root, 'source.js');
        await fsp.writeFile(source, `${code}\nexport function work() {}\n`);
        await fsp.symlink('blocked.js', path.join(root, 'blocked.js'));
        const resource = retryQuickly(create(source));
        const compile = jest.spyOn(resource, 'esbuild');

        await expect(resource.reconcile()).rejects.toThrow('Top-level await');
        expect(compile).toHaveBeenCalledTimes(1);
      } finally {
        await fsp.rm(root, { force: true, recursive: true });
      }
    },
  );

  it('compiles an executable once even if its cleanup fails too', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wharfie-source-'));
    try {
      const source = path.join(root, 'source.js');
      await fsp.writeFile(source, 'await 1;\n');
      const [, [, createExecutable]] = compilers;
      const resource = retryQuickly(createExecutable(source));
      const compile = jest.spyOn(resource, 'esbuild');
      const cleanupFailure = new Error('cannot remove the build directory');
      const remove = fsp.rm;
      jest.spyOn(fsp, 'rm').mockImplementationOnce(async (...args) => {
        await remove(...args);
        throw cleanupFailure;
      });

      await expect(resource.reconcile()).rejects.toMatchObject({
        errors: [
          { message: expect.stringContaining('Top-level await') },
          cleanupFailure,
        ],
      });
      expect(compile).toHaveBeenCalledTimes(1);
    } finally {
      await fsp.rm(root, { force: true, recursive: true });
    }
  });

  /** @type {[string, (source: string) => Promise<void>][]} */
  const unreadable = [
    // A link to itself can't be followed, even by root.
    [
      'Cannot read directory',
      async (source) => await fsp.symlink(source, source),
    ],
    [
      'Cannot read file',
      async (source) => {
        const config = path.join(path.dirname(source), 'tsconfig.json');
        await fsp.writeFile(source, '');
        await fsp.writeFile(config, '{"extends":"./base.json"}');
        await fsp.symlink(
          'base.json',
          path.join(path.dirname(source), 'base.json'),
        );
      },
    ],
    [
      'Could not resolve',
      async (source) => {
        const library = path.join(path.dirname(source), 'lib');
        await fsp.writeFile(source, "import './lib';");
        await fsp.mkdir(library);
        await fsp.symlink('index.js', path.join(library, 'index.js'));
      },
    ],
  ];

  // These use esbuild's own errors, because the check depends on their wording.
  it.each(
    compilers.flatMap(([kind, create]) =>
      unreadable.map(
        ([text, block]) => /** @type {const} */ ([kind, text, create, block]),
      ),
    ),
  )(
    'retries an %s when esbuild reports only: %s',
    async (_kind, text, create, block) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wharfie-source-'));
      try {
        const source = path.join(root, 'source.js');
        await block(source);
        const resource = retryQuickly(create(source));
        const attempt = jest
          .spyOn(resource, '_reconcile')
          .mockImplementationOnce(async () => {
            if (resource instanceof SeaBuild) await resource.esbuild(root);
            else await resource.esbuild();
          })
          .mockResolvedValueOnce(undefined);

        await resource.reconcile();
        expect(attempt).toHaveBeenCalledTimes(2);
        await expect(attempt.mock.results[0].value).rejects.toThrow(text);
      } finally {
        await fsp.rm(root, { force: true, recursive: true });
      }
    },
  );

  it.each(compilers)(
    'retries an %s after a temporary failure',
    async (_kind, create) => {
      const resource = retryQuickly(create('/app/source.js'));
      // Node reports a refused connection with a list of errors, as esbuild
      // does for source errors.
      const refused = new AggregateError(
        [new Error('connect ECONNREFUSED ::1:443')],
        'connection refused',
      );
      const attempt = jest
        .spyOn(resource, '_reconcile')
        .mockRejectedValueOnce(refused)
        .mockRejectedValueOnce(new Error('The service was stopped'))
        .mockResolvedValueOnce(undefined);

      await resource.reconcile();
      expect(attempt).toHaveBeenCalledTimes(3);
      expect(resource.isStable()).toBe(true);
    },
  );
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
