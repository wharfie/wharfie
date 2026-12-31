import { createHmac } from 'node:crypto';
import fs, {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

import { afterEach, describe, expect, it, jest } from '@jest/globals';

import {
  HETZNER_CREDENTIAL_BINDING_EVIDENCE_KIND,
  HETZNER_CREDENTIAL_BINDING_FILE_NAME,
  HETZNER_CREDENTIAL_BINDING_KIND,
  HETZNER_CREDENTIAL_BINDING_SCHEMA_VERSION,
  HETZNER_CREDENTIAL_TOKEN_MAX_BYTES,
  HetznerCredentialBindingInvalidError,
  HetznerCredentialBindingMissingError,
  HetznerCredentialBindingMismatchError,
  createHetznerCredentialBindingStore,
  validateHetznerCredentialBindingEvidence,
} from '../../../../src/core/runtime/providers/hetzner/credential-binding.js';
import {
  createDomainSeparatedSha256Id,
  sha256Base64Url,
} from '../../../../src/core/runtime/content-id.js';

const TOKEN = 'hcloud-preview-token-abcdefghijklmnopqrstuvwxyz012345';
/** @type {string[]} */
const temporaryRoots = [];

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true })),
  );
});

/** @param {string} [name] */
function deploymentInstanceId(name = 'hello-production') {
  return createDomainSeparatedSha256Id({
    domain: 'wharfie:test-single-node-deployment:v1',
    prefix: 'wsnd1',
    payload: name,
  });
}

/** @param {number} first */
function deterministicRandomBytes(first) {
  let value = first;
  /** @param {number} size */
  return (size) => {
    if (size !== 32) throw new Error('unexpected entropy request');
    const bytes = Buffer.alloc(32, value);
    value = (value + 1) & 0xff;
    return bytes;
  };
}

/**
 * @param {{randomBytes?: (size: number) => Uint8Array}} [options]
 */
async function makeFixture(options = {}) {
  const parent = await mkdtemp(
    join(tmpdir(), 'wharfie-hetzner-credential-binding-'),
  );
  temporaryRoots.push(parent);
  await chmod(parent, 0o700);
  const root = join(parent, 'bindings');
  const store = createHetznerCredentialBindingStore({
    root,
    ...(options.randomBytes ? { randomBytes: options.randomBytes } : {}),
  });
  return { parent, root, store };
}

/** @param {string} root @param {string} instanceId */
function bindingPaths(root, instanceId) {
  const directory = join(root, instanceId);
  return {
    directory,
    bindingPath: join(directory, HETZNER_CREDENTIAL_BINDING_FILE_NAME),
  };
}

/** @param {string} instanceId @param {string} [token] */
function ensureRequest(instanceId, token = TOKEN) {
  return { deploymentInstanceId: instanceId, token };
}

describe('Hetzner credential binding store', () => {
  it('constructs without reading an environment token or writing local state', async () => {
    const { root, store } = await makeFixture();

    expect(Object.isFrozen(store)).toBe(true);
    await expect(lstat(root)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('requires an existing binding without creating missing local state', async () => {
    const { root, store } = await makeFixture();
    const instanceId = deploymentInstanceId();

    await expect(
      store.requireBinding(ensureRequest(instanceId)),
    ).rejects.toBeInstanceOf(HetznerCredentialBindingMissingError);
    await expect(lstat(root)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('treats an existing empty deployment directory as missing without writing', async () => {
    const { root, store } = await makeFixture();
    const instanceId = deploymentInstanceId();
    const paths = bindingPaths(root, instanceId);
    await mkdir(root, { mode: 0o700 });
    await mkdir(paths.directory, { mode: 0o700 });

    await expect(
      store.requireBinding(ensureRequest(instanceId)),
    ).rejects.toBeInstanceOf(HetznerCredentialBindingMissingError);
    expect(await readdir(paths.directory)).toEqual([]);
  });

  it('verifies an existing binding through a read-only path', async () => {
    const randomBytes = jest.fn(deterministicRandomBytes(9));
    const { root, store } = await makeFixture({ randomBytes });
    const instanceId = deploymentInstanceId();
    const evidence = await store.ensureBinding(ensureRequest(instanceId));
    const paths = bindingPaths(root, instanceId);
    const beforeText = await readFile(paths.bindingPath, 'utf8');
    const beforeNames = await readdir(paths.directory);
    const beforeStats = await lstat(paths.bindingPath);

    await expect(
      store.requireBinding(ensureRequest(instanceId)),
    ).resolves.toEqual(evidence);

    const afterStats = await lstat(paths.bindingPath);
    expect(randomBytes).toHaveBeenCalledTimes(1);
    expect(await readFile(paths.bindingPath, 'utf8')).toBe(beforeText);
    expect(await readdir(paths.directory)).toEqual(beforeNames);
    expect({
      dev: afterStats.dev,
      ino: afterStats.ino,
      mode: afterStats.mode,
      nlink: afterStats.nlink,
      size: afterStats.size,
      mtimeMs: afterStats.mtimeMs,
      ctimeMs: afterStats.ctimeMs,
    }).toEqual({
      dev: beforeStats.dev,
      ino: beforeStats.ino,
      mode: beforeStats.mode,
      nlink: beforeStats.nlink,
      size: beforeStats.size,
      mtimeMs: beforeStats.mtimeMs,
      ctimeMs: beforeStats.ctimeMs,
    });
  });

  it('rejects a wrong token without rebinding or writing state', async () => {
    const randomBytes = jest.fn(deterministicRandomBytes(11));
    const { root, store } = await makeFixture({ randomBytes });
    const instanceId = deploymentInstanceId();
    await store.ensureBinding(ensureRequest(instanceId));
    const paths = bindingPaths(root, instanceId);
    const beforeText = await readFile(paths.bindingPath, 'utf8');
    const beforeNames = await readdir(paths.directory);
    const beforeStats = await lstat(paths.bindingPath);
    const changed = 'hcloud-wrong-token-sentinel';

    let thrown;
    try {
      await store.requireBinding(ensureRequest(instanceId, changed));
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(HetznerCredentialBindingMismatchError);
    expect(String(thrown)).not.toContain(changed);
    const afterStats = await lstat(paths.bindingPath);
    expect(randomBytes).toHaveBeenCalledTimes(1);
    expect(await readFile(paths.bindingPath, 'utf8')).toBe(beforeText);
    expect(await readdir(paths.directory)).toEqual(beforeNames);
    expect({
      dev: afterStats.dev,
      ino: afterStats.ino,
      mode: afterStats.mode,
      nlink: afterStats.nlink,
      size: afterStats.size,
      mtimeMs: afterStats.mtimeMs,
      ctimeMs: afterStats.ctimeMs,
    }).toEqual({
      dev: beforeStats.dev,
      ino: beforeStats.ino,
      mode: beforeStats.mode,
      nlink: beforeStats.nlink,
      size: beforeStats.size,
      mtimeMs: beforeStats.mtimeMs,
      ctimeMs: beforeStats.ctimeMs,
    });
  });

  it('persists only a canonical salted HMAC verifier with private modes', async () => {
    const { root, store } = await makeFixture({
      randomBytes: deterministicRandomBytes(7),
    });
    const instanceId = deploymentInstanceId();
    const evidence = await store.ensureBinding(ensureRequest(instanceId));
    const paths = bindingPaths(root, instanceId);
    const text = await readFile(paths.bindingPath, 'utf8');
    const document = JSON.parse(text);

    expect(evidence).toEqual({
      schemaVersion: HETZNER_CREDENTIAL_BINDING_SCHEMA_VERSION,
      kind: HETZNER_CREDENTIAL_BINDING_EVIDENCE_KIND,
      deploymentInstanceId: instanceId,
      bindingId: expect.stringMatching(/^whcb1_[A-Za-z0-9_-]{43}$/u),
    });
    expect(Object.isFrozen(evidence)).toBe(true);
    expect(evidence).not.toHaveProperty('salt');
    expect(evidence).not.toHaveProperty('verifier');
    expect(evidence).not.toHaveProperty('token');
    expect(text).not.toContain(TOKEN);
    expect(text.endsWith('\n')).toBe(true);
    expect(Object.keys(document)).toEqual([
      'bindingId',
      'deploymentInstanceId',
      'kind',
      'salt',
      'schemaVersion',
      'verifier',
    ]);
    expect(document.kind).toBe(HETZNER_CREDENTIAL_BINDING_KIND);
    expect(document.salt).toBe(Buffer.alloc(32, 7).toString('base64url'));
    expect(document.verifier).toBe(
      createHmac('sha256', Buffer.alloc(32, 7))
        .update(TOKEN, 'utf8')
        .digest('base64url'),
    );
    expect((await lstat(root)).mode & 0o777).toBe(0o700);
    expect((await lstat(paths.directory)).mode & 0o777).toBe(0o700);
    expect((await lstat(paths.bindingPath)).mode & 0o777).toBe(0o600);
    expect((await lstat(root)).isSymbolicLink()).toBe(false);
    expect((await lstat(paths.directory)).isSymbolicLink()).toBe(false);
    expect((await lstat(paths.bindingPath)).isSymbolicLink()).toBe(false);
    expect(await readdir(paths.directory)).toEqual([
      HETZNER_CREDENTIAL_BINDING_FILE_NAME,
    ]);
  });

  it('reuses one stable binding for the same token without rewriting it', async () => {
    const { root, store } = await makeFixture({
      randomBytes: deterministicRandomBytes(11),
    });
    const instanceId = deploymentInstanceId();
    const paths = bindingPaths(root, instanceId);
    const first = await store.ensureBinding(ensureRequest(instanceId));
    const firstText = await readFile(paths.bindingPath, 'utf8');
    const firstStats = await lstat(paths.bindingPath);
    const second = await store.ensureBinding(ensureRequest(instanceId));
    const secondStats = await lstat(paths.bindingPath);

    expect(second).toEqual(first);
    expect(await readFile(paths.bindingPath, 'utf8')).toBe(firstText);
    expect(secondStats.dev).toBe(firstStats.dev);
    expect(secondStats.ino).toBe(firstStats.ino);
    expect(secondStats.mtimeMs).toBe(firstStats.mtimeMs);
  });

  it('rejects a changed token without leaking it or mutating the winner', async () => {
    const { root, store } = await makeFixture();
    const instanceId = deploymentInstanceId();
    const paths = bindingPaths(root, instanceId);
    const evidence = await store.ensureBinding(ensureRequest(instanceId));
    const before = await readFile(paths.bindingPath, 'utf8');
    const changed = 'hcloud-changed-token-sentinel-that-must-never-leak';
    let thrown;
    try {
      await store.ensureBinding(ensureRequest(instanceId, changed));
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(HetznerCredentialBindingMismatchError);
    expect(String(thrown)).not.toContain(changed);
    expect(await readFile(paths.bindingPath, 'utf8')).toBe(before);
    expect(await store.ensureBinding(ensureRequest(instanceId))).toEqual(
      evidence,
    );
    expect(before).not.toContain(changed);
  });

  it.each([
    ['empty', ''],
    ['leading whitespace', ' token'],
    ['trailing whitespace', 'token '],
    ['newline', 'token\n'],
    ['NUL', 'token\0value'],
    ['C1 control', `token${String.fromCharCode(0x85)}value`],
    ['lone surrogate', `token${String.fromCharCode(0xd800)}value`],
    ['oversize UTF-8', 'é'.repeat(2049)],
  ])('rejects a %s token without writing a binding', async (_name, token) => {
    const { root, store } = await makeFixture();
    const instanceId = deploymentInstanceId();
    let thrown;
    try {
      await store.ensureBinding(ensureRequest(instanceId, token));
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(TypeError);
    if (token.length > 0) expect(String(thrown)).not.toContain(token);
    await expect(lstat(root)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('accepts an exact 4096-byte trimmed token', async () => {
    const { store } = await makeFixture();
    const token = 'a'.repeat(HETZNER_CREDENTIAL_TOKEN_MAX_BYTES);

    await expect(
      store.ensureBinding(ensureRequest(deploymentInstanceId(), token)),
    ).resolves.toMatchObject({
      kind: HETZNER_CREDENTIAL_BINDING_EVIDENCE_KIND,
    });
  });

  it.each([
    ['relative root', 'relative/bindings'],
    ['noncanonical root', '/tmp/../tmp/wharfie-bindings'],
    ['root with newline', '/tmp/wharfie\nbindings'],
  ])('rejects a %s', (_name, root) => {
    expect(() => createHetznerCredentialBindingStore({ root })).toThrow(
      /canonical absolute path/u,
    );
  });

  it('requires exact data-only options and a valid entropy source', async () => {
    const { parent } = await makeFixture();
    const root = join(parent, 'another-binding-root');

    expect(() =>
      createHetznerCredentialBindingStore({ root, extra: true }),
    ).toThrow(/exact fields/u);
    expect(() =>
      createHetznerCredentialBindingStore({
        root,
        randomBytes: /** @type {any} */ (null),
      }),
    ).toThrow(/must be a function/u);
    const accessor = {};
    Object.defineProperty(accessor, 'root', {
      enumerable: true,
      get() {
        return root;
      },
    });
    expect(() => createHetznerCredentialBindingStore(accessor)).toThrow(
      /enumerable value/u,
    );

    const badEntropyStore = createHetznerCredentialBindingStore({
      root,
      randomBytes: () => Buffer.alloc(31),
    });
    await expect(
      badEntropyStore.ensureBinding(ensureRequest(deploymentInstanceId())),
    ).rejects.toThrow(/exactly 32 bytes/u);
  });

  it('requires an exact wsnd1 selection and rejects secret-bearing extras', async () => {
    const { store } = await makeFixture();
    const sentinel = 'secret-request-extra-that-must-not-appear';
    let thrown;
    try {
      await store.ensureBinding({
        ...ensureRequest(deploymentInstanceId()),
        credentials: sentinel,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(TypeError);
    expect(String(thrown)).not.toContain(sentinel);
    await expect(
      store.ensureBinding({
        deploymentInstanceId: `wic1_${'A'.repeat(43)}`,
        token: TOKEN,
      }),
    ).rejects.toThrow(/wsnd1_/u);
  });
});

describe('Hetzner credential binding corruption boundaries', () => {
  it.each([
    ['malformed JSON', () => '{\n'],
    [
      'unexpected document field',
      /** @param {Record<string, any>} document */
      (document) =>
        `${JSON.stringify({ ...document, tokenHint: 'not-allowed' })}\n`,
    ],
    [
      'noncanonical whitespace',
      /** @param {Record<string, any>} document */
      (document) => `${JSON.stringify(document, null, 2)}\n`,
    ],
    [
      'changed verifier',
      /** @param {Record<string, any>} document */
      (document) =>
        `${JSON.stringify({
          ...document,
          verifier: sha256Base64Url('changed-verifier'),
        })}\n`,
    ],
    [
      'changed deployment identity',
      /** @param {Record<string, any>} document */
      (document) =>
        `${JSON.stringify({
          ...document,
          deploymentInstanceId: deploymentInstanceId('another-deployment'),
        })}\n`,
    ],
  ])('rejects %s', async (_name, mutate) => {
    const { root, store } = await makeFixture();
    const instanceId = deploymentInstanceId();
    const paths = bindingPaths(root, instanceId);
    await store.ensureBinding(ensureRequest(instanceId));
    const document = JSON.parse(await readFile(paths.bindingPath, 'utf8'));
    await writeFile(paths.bindingPath, mutate(document), { mode: 0o600 });

    await expect(
      store.ensureBinding(ensureRequest(instanceId)),
    ).rejects.toBeInstanceOf(HetznerCredentialBindingInvalidError);
  });

  it.each([
    [
      'root',
      /** @param {{root: string}} value */
      async ({ root }) => chmod(root, 0o755),
    ],
    [
      'deployment directory',
      /** @param {{paths: ReturnType<typeof bindingPaths>}} value */
      async ({ paths }) => chmod(paths.directory, 0o755),
    ],
    [
      'binding file',
      /** @param {{paths: ReturnType<typeof bindingPaths>}} value */
      async ({ paths }) => chmod(paths.bindingPath, 0o644),
    ],
  ])('rejects an unsafe %s mode', async (_name, corrupt) => {
    const { root, store } = await makeFixture();
    const instanceId = deploymentInstanceId();
    const paths = bindingPaths(root, instanceId);
    await store.ensureBinding(ensureRequest(instanceId));
    await corrupt({ root, paths });

    await expect(
      store.ensureBinding(ensureRequest(instanceId)),
    ).rejects.toBeInstanceOf(HetznerCredentialBindingInvalidError);
  });

  it('refuses a symlinked binding file without following its target', async () => {
    const { parent, root, store } = await makeFixture();
    const instanceId = deploymentInstanceId();
    const paths = bindingPaths(root, instanceId);
    await store.ensureBinding(ensureRequest(instanceId));
    const external = join(parent, 'external-binding.json');
    await rename(paths.bindingPath, external);
    await symlink(external, paths.bindingPath);

    await expect(
      store.ensureBinding(ensureRequest(instanceId)),
    ).rejects.toBeInstanceOf(HetznerCredentialBindingInvalidError);
    expect((await lstat(paths.bindingPath)).isSymbolicLink()).toBe(true);
    expect(await readFile(external, 'utf8')).not.toContain(TOKEN);
  });

  it('refuses symlinked managed directories', async () => {
    const first = await makeFixture();
    const rootTarget = join(first.parent, 'root-target');
    await mkdir(rootTarget, { mode: 0o700 });
    await symlink(rootTarget, first.root);
    await expect(
      first.store.ensureBinding(ensureRequest(deploymentInstanceId())),
    ).rejects.toBeInstanceOf(HetznerCredentialBindingInvalidError);

    const second = await makeFixture();
    const existingId = deploymentInstanceId('existing');
    await second.store.ensureBinding(ensureRequest(existingId));
    const target = join(second.parent, 'instance-target');
    await mkdir(target, { mode: 0o700 });
    const symlinkedId = deploymentInstanceId('symlinked');
    await symlink(target, join(second.root, symlinkedId));
    await expect(
      second.store.ensureBinding(ensureRequest(symlinkedId)),
    ).rejects.toBeInstanceOf(HetznerCredentialBindingInvalidError);
  });
});

/**
 * A legacy retry used new salt and published its own candidate beside the
 * first one. Construct that directory without running an old binary.
 * @param {{empty?:boolean, token?:string, otherDeployment?:boolean}} [options]
 */
async function legacyPublication(options = {}) {
  const { root, store, parent } = await makeFixture();
  const id = deploymentInstanceId();
  const paths = bindingPaths(root, id);
  const first = await store.ensureBinding(
    ensureRequest(
      options.otherDeployment ? deploymentInstanceId('other') : id,
      options.token,
    ),
  );
  const held = join(parent, 'held');
  await rename(
    bindingPaths(root, first.deploymentInstanceId).bindingPath,
    held,
  );
  if (options.empty) await writeFile(held, '');
  const request = ensureRequest(id);
  const winner = await store.ensureBinding(request);
  const temporary = join(
    paths.directory,
    `.binding.4242.1.${first.bindingId}.tmp`,
  );
  await rename(held, temporary);
  return { root, store, parent, paths, request, temporary, winner };
}

describe('Hetzner credential binding concurrency and removal', () => {
  it.each(['initial stat', 'partial write', 'file sync', 'replacement'])(
    'cleans only the failed writer’s own temporary inode after %s',
    async (failure) => {
      const { root, parent, store } = await makeFixture();
      const id = deploymentInstanceId();
      const paths = bindingPaths(root, id);
      const request = ensureRequest(id);
      const injected = new Error('injected publication failure');
      const held = join(parent, 'held');
      const opening = jest
        .spyOn(fs, 'open')
        .mockImplementation(async (...args) => {
          const handle = await open(...args);
          const [file] = args;
          if (typeof file !== 'string' || !file.endsWith('.tmp')) return handle;
          if (failure === 'initial stat') {
            jest.spyOn(handle, 'stat').mockRejectedValueOnce(injected);
          } else if (failure === 'file sync') {
            jest.spyOn(handle, 'sync').mockRejectedValueOnce(injected);
          } else {
            jest.spyOn(handle, 'writeFile').mockImplementationOnce(async () => {
              await handle.write('{');
              if (failure === 'replacement') {
                await rename(file, held);
                await writeFile(file, '!', { mode: 0o600 });
              }
              throw injected;
            });
          }
          return handle;
        });
      try {
        await expect(store.ensureBinding(request)).rejects.toBe(injected);
      } finally {
        opening.mockRestore();
      }
      await expect(lstat(paths.bindingPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      const entries = await readdir(paths.directory);
      if (failure === 'replacement') {
        expect(entries).toHaveLength(1);
        expect(await readFile(join(paths.directory, entries[0]), 'utf8')).toBe(
          '!',
        );
        expect(await readFile(held, 'utf8')).toBe('{');
        await expect(store.ensureBinding(request)).rejects.toBeInstanceOf(
          HetznerCredentialBindingInvalidError,
        );
      } else {
        expect(entries).toEqual([]);
        const published = await store.ensureBinding(request);
        await expect(store.requireBinding(request)).resolves.toEqual(published);
      }
    },
  );

  it('rechecks the published winner while a slower competing writer finishes', async () => {
    const { store, request, temporary, winner, paths } =
      await legacyPublication();
    // A concurrent writer has only partially written its private candidate.
    // It loses the link race and removes its own name after more than 100ms.
    await writeFile(temporary, '{');
    const before = await lstat(paths.bindingPath);
    const [required, ensured] = await Promise.all([
      store.requireBinding(request),
      store.ensureBinding(request),
      wait(125).then(() => unlink(temporary)),
    ]);
    expect(required).toEqual(winner);
    expect(ensured).toEqual(winner);
    expect(await lstat(paths.bindingPath)).toMatchObject({
      ino: before.ino,
      nlink: 1,
    });
  });

  it.each(['empty', 'complete'])(
    'keeps the published winner beside a separate %s legacy candidate',
    async (kind) => {
      const { root, paths, request, temporary, winner } =
        await legacyPublication({ empty: kind === 'empty' });
      const before = await readFile(temporary);
      const inode = (await lstat(paths.bindingPath)).ino;
      const randomBytes = jest.fn(deterministicRandomBytes(40));
      const restarted = createHetznerCredentialBindingStore({
        root,
        randomBytes,
      });
      await expect(restarted.requireBinding(request)).resolves.toEqual(winner);
      await expect(
        restarted.ensureBinding({ ...request, token: 'different' }),
      ).rejects.toBeInstanceOf(HetznerCredentialBindingMismatchError);
      await expect(restarted.ensureBinding(request)).resolves.toEqual(winner);
      // A subsequent interrupted link cleanup can coexist with the old orphan.
      await link(
        paths.bindingPath,
        join(paths.directory, `.binding.42.2.${winner.bindingId}.tmp`),
      );
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          i % 2
            ? restarted.ensureBinding(request)
            : restarted.requireBinding(request),
        ),
      );
      expect(results).toEqual(Array(12).fill(winner));
      expect(randomBytes).not.toHaveBeenCalled();
      // Removal evidence covers only the winner, not the unrelated inode.
      await expect(restarted.removeBinding(winner)).rejects.toBeInstanceOf(
        HetznerCredentialBindingInvalidError,
      );
      expect(await readFile(temporary)).toEqual(before);
      expect(await lstat(paths.bindingPath)).toMatchObject({
        ino: inode,
        nlink: 1,
      });
      expect(await readdir(paths.directory)).toHaveLength(2);
    },
  );

  it.each([
    'other deployment',
    'different token',
    'wrong filename',
    'hard link',
    'symlink',
    'mode',
    'truncated',
    'noncanonical digest',
  ])(
    'rejects a legacy-looking %s without changing either file',
    async (kind) => {
      const { store, parent, paths, request, temporary } =
        await legacyPublication({
          token: kind === 'different token' ? 'different' : TOKEN,
          otherDeployment: kind === 'other deployment',
          empty: kind === 'noncanonical digest',
        });
      if (kind === 'wrong filename' || kind === 'noncanonical digest') {
        const digest =
          kind === 'noncanonical digest'
            ? 'x'.repeat(43)
            : sha256Base64Url('other');
        await rename(
          temporary,
          join(paths.directory, `.binding.4242.1.whcb1_${digest}.tmp`),
        );
      }
      if (kind === 'hard link') await link(temporary, join(parent, 'external'));
      if (kind === 'symlink') {
        const external = join(parent, 'external');
        await rename(temporary, external);
        await symlink(external, temporary);
      }
      if (kind === 'mode') await chmod(temporary, 0o644);
      if (kind === 'truncated') await writeFile(temporary, '{');
      const before = await readdir(paths.directory);
      const winner = await readFile(paths.bindingPath);
      for (const operation of [store.requireBinding, store.ensureBinding]) {
        await expect(operation(request)).rejects.toBeInstanceOf(
          HetznerCredentialBindingInvalidError,
        );
      }
      expect(await readdir(paths.directory)).toEqual(before);
      expect(await readFile(paths.bindingPath)).toEqual(winner);
    },
  );

  it('publishes a fresh winner beside one empty pre-write without authenticating or changing the empty file', async () => {
    const { store, root, paths, request, temporary } = await legacyPublication({
      empty: true,
    });
    await unlink(paths.bindingPath);
    const before = await lstat(temporary);
    await expect(store.requireBinding(request)).rejects.toBeInstanceOf(
      HetznerCredentialBindingInvalidError,
    );
    await expect(lstat(paths.bindingPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    const writers = Array.from({ length: 12 }, (_, i) =>
      createHetznerCredentialBindingStore({
        root,
        randomBytes: deterministicRandomBytes(50 + i),
      }),
    );
    const results = await Promise.all(
      writers.map((writer) => writer.ensureBinding(request)),
    );
    expect(results).toEqual(Array(12).fill(results[0]));
    expect(temporary).not.toContain(results[0].bindingId);
    await expect(store.requireBinding(request)).resolves.toEqual(results[0]);
    await expect(
      store.ensureBinding({ ...request, token: 'changed' }),
    ).rejects.toBeInstanceOf(HetznerCredentialBindingMismatchError);
    expect(await lstat(temporary)).toMatchObject({
      ino: before.ino,
      size: 0,
      nlink: 1,
    });
    expect((await lstat(paths.bindingPath)).ino).not.toBe(before.ino);
    expect(await readdir(paths.directory)).toHaveLength(2);
  });

  it.each([
    'ambiguous',
    'linked',
    'wrong mode',
    'malformed ID',
    'future dated',
  ])(
    'rejects an unsafe empty pre-write (%s) without creating a binding',
    async (kind) => {
      const { store, parent, paths, temporary, request } =
        await legacyPublication({ empty: true });
      await unlink(paths.bindingPath);
      const extra = join(
        paths.directory,
        `.binding.42.1.whcb1_${sha256Base64Url('other')}.tmp`,
      );
      if (kind === 'ambiguous') await writeFile(extra, '', { mode: 0o600 });
      if (kind === 'linked') await link(temporary, join(parent, 'external'));
      if (kind === 'wrong mode') await chmod(temporary, 0o644);
      if (kind === 'future dated') {
        const future = new Date(Date.now() + 60000);
        await utimes(temporary, future, future);
      }
      if (kind === 'malformed ID')
        await rename(
          temporary,
          join(paths.directory, `.binding.42.1.whcb1_${'x'.repeat(43)}.tmp`),
        );
      const before = await readdir(paths.directory);
      await expect(store.ensureBinding(request)).rejects.toBeInstanceOf(
        HetznerCredentialBindingInvalidError,
      );
      expect(await readdir(paths.directory)).toEqual(before);
    },
  );

  it('refuses to publish if the empty candidate starts receiving data before the link', async () => {
    const { root, paths, temporary, request } = await legacyPublication({
      empty: true,
    });
    await unlink(paths.bindingPath);
    const { writeFileSync } = await import('node:fs');
    const writer = createHetznerCredentialBindingStore({
      root,
      randomBytes: () => {
        writeFileSync(temporary, '{');
        return Buffer.alloc(32, 77);
      },
    });
    await expect(writer.ensureBinding(request)).rejects.toBeInstanceOf(
      HetznerCredentialBindingInvalidError,
    );
    await expect(lstat(paths.bindingPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await readFile(temporary, 'utf8')).toBe('{');
  });

  it('resumes a synced but unlinked winner beside its older empty pre-write after a second crash', async () => {
    const { root, paths, request, temporary, winner } = await legacyPublication(
      { empty: true },
    );
    const synced = join(
      paths.directory,
      `.binding.11.2.${winner.bindingId}.tmp`,
    );
    await rename(paths.bindingPath, synced);
    const before = await lstat(synced);
    const empty = await lstat(temporary);
    const randomBytes = jest.fn(deterministicRandomBytes(10));
    const restarted = createHetznerCredentialBindingStore({
      root,
      randomBytes,
    });
    await expect(restarted.requireBinding(request)).rejects.toBeInstanceOf(
      HetznerCredentialBindingInvalidError,
    );
    await expect(
      restarted.ensureBinding({ ...request, token: 'different' }),
    ).rejects.toBeInstanceOf(HetznerCredentialBindingMismatchError);
    await expect(lstat(paths.bindingPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    const results = await Promise.all(
      Array.from({ length: 8 }, () => restarted.ensureBinding(request)),
    );
    expect(results).toEqual(Array(8).fill(winner));
    expect(randomBytes).not.toHaveBeenCalled();
    expect(await lstat(paths.bindingPath)).toMatchObject({
      ino: before.ino,
      nlink: 1,
    });
    expect(await lstat(temporary)).toMatchObject({
      ino: empty.ino,
      nlink: 1,
      size: 0,
    });
    expect(await readdir(paths.directory)).toHaveLength(2);
    await expect(restarted.requireBinding(request)).resolves.toEqual(winner);
  });

  it.each([
    'two complete',
    'later empty',
    'partial',
    'unverified link',
    'wrong name',
    'extra candidate',
  ])(
    'does not choose between unlinked temporary bindings: %s',
    async (kind) => {
      const { store, parent, paths, request, temporary, winner } =
        await legacyPublication({ empty: kind !== 'two complete' });
      const synced = join(
        paths.directory,
        `.binding.99.2.${kind === 'wrong name' ? `whcb1_${sha256Base64Url('other')}` : winner.bindingId}.tmp`,
      );
      await rename(paths.bindingPath, synced);
      if (kind === 'later empty') {
        const future = new Date(Date.now() + 60000);
        await utimes(temporary, future, future);
      }
      if (kind === 'partial') await writeFile(synced, '{');
      if (kind === 'unverified link')
        await link(temporary, join(parent, 'extra'));
      if (kind === 'extra candidate')
        await writeFile(
          join(
            paths.directory,
            `.binding.99.3.whcb1_${sha256Base64Url('extra')}.tmp`,
          ),
          '',
          { mode: 0o600 },
        );
      const names = await readdir(paths.directory);
      await expect(store.ensureBinding(request)).rejects.toBeInstanceOf(
        HetznerCredentialBindingInvalidError,
      );
      expect(await readdir(paths.directory)).toEqual(names);
    },
  );

  it('resumes an unpublished, synced candidate only with the matching token', async () => {
    const { root, store } = await makeFixture();
    const instanceId = deploymentInstanceId();
    const paths = bindingPaths(root, instanceId);
    const evidence = await store.ensureBinding(ensureRequest(instanceId));
    const temporary = join(
      paths.directory,
      `.binding.1.1.${evidence.bindingId}.tmp`,
    );
    await rename(paths.bindingPath, temporary);
    const restarted = createHetznerCredentialBindingStore({ root });
    await expect(
      restarted.requireBinding(ensureRequest(instanceId)),
    ).rejects.toBeInstanceOf(HetznerCredentialBindingMissingError);
    await expect(
      restarted.ensureBinding(ensureRequest(instanceId, 'different')),
    ).rejects.toBeInstanceOf(HetznerCredentialBindingMismatchError);
    await expect(lstat(paths.bindingPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        restarted.ensureBinding(ensureRequest(instanceId)),
      ),
    );
    expect(results).toEqual(Array(8).fill(evidence));
    expect(await readdir(paths.directory)).toEqual(['binding.json']);
    await expect(
      restarted.requireBinding(ensureRequest(instanceId)),
    ).resolves.toEqual(evidence);
  });

  it.each(['removed', 'replaced alias', 'replaced winner'])(
    'checks the exact winner when a temporary stat races unlink (%s)',
    async (kind) => {
      const { root, parent, store } = await makeFixture();
      const instanceId = deploymentInstanceId();
      const paths = bindingPaths(root, instanceId);
      const request = ensureRequest(instanceId);
      const evidence = await store.ensureBinding(request);
      const temporary = join(
        paths.directory,
        `.binding.1.1.${evidence.bindingId}.tmp`,
      );
      const replacement = join(parent, 'replacement');
      await writeFile(replacement, await readFile(paths.bindingPath), {
        mode: 0o600,
      });
      await link(paths.bindingPath, temporary);
      let reads = 0;
      const stat = jest
        .spyOn(fs, 'lstat')
        .mockImplementation(async (file, options) => {
          if (file !== temporary || ++reads !== 2) return lstat(file, options);
          // The name was resolved before another caller removed the alias.
          // Return the kernel's updated metadata for that same inode.
          await unlink(temporary);
          const result = await lstat(paths.bindingPath, options);
          if (kind === 'replaced alias') await rename(replacement, temporary);
          if (kind === 'replaced winner')
            await rename(replacement, paths.bindingPath);
          return result;
        });
      try {
        if (kind === 'removed')
          await expect(store.ensureBinding(request)).resolves.toEqual(evidence);
        else
          await expect(store.ensureBinding(request)).rejects.toBeInstanceOf(
            HetznerCredentialBindingInvalidError,
          );
      } finally {
        stat.mockRestore();
      }
      expect(reads).toBeGreaterThanOrEqual(2);
      expect((await lstat(paths.bindingPath)).nlink).toBe(1);
      if (kind === 'replaced alias')
        expect((await lstat(temporary)).nlink).toBe(1);
    },
  );

  it('checks the token on the first descriptor even if publication cleanup finishes during the read', async () => {
    const { root, store } = await makeFixture();
    const id = deploymentInstanceId();
    const { directory, bindingPath } = bindingPaths(root, id);
    const evidence = await store.ensureBinding(ensureRequest(id));
    const temporary = join(directory, `.binding.1.1.${evidence.bindingId}.tmp`);
    await link(bindingPath, temporary);

    let reads = 0;
    const opening = jest
      .spyOn(fs, 'open')
      .mockImplementation(async (...args) => {
        const handle = await open(...args);
        if (args[0] !== bindingPath || ++reads !== 1) return handle;
        const before = await handle.stat();
        jest.spyOn(handle, 'stat').mockImplementationOnce(async () => {
          expect(before.nlink).toBe(2);
          await unlink(temporary);
          return before;
        });
        return handle;
      });
    try {
      // Unlike an invalid snapshot, a token mismatch must surface immediately,
      // without retrying against the now single-linked winner.
      await expect(
        store.requireBinding(ensureRequest(id, 'different')),
      ).rejects.toBeInstanceOf(HetznerCredentialBindingMismatchError);
      expect(reads).toBe(1);
    } finally {
      opening.mockRestore();
    }
    expect((await lstat(bindingPath)).nlink).toBe(1);
    await expect(store.requireBinding(ensureRequest(id))).resolves.toEqual(
      evidence,
    );
  });

  it('reads a spent publication link without writes and tolerates concurrent exact cleanup', async () => {
    const { root, store } = await makeFixture();
    const instanceId = deploymentInstanceId();
    const paths = bindingPaths(root, instanceId);
    const evidence = await store.ensureBinding(ensureRequest(instanceId));
    const temporary = join(
      paths.directory,
      `.binding.1.1.${evidence.bindingId}.tmp`,
    );
    await link(paths.bindingPath, temporary);
    await expect(
      store.requireBinding(ensureRequest(instanceId)),
    ).resolves.toEqual(evidence);
    await expect(
      store.ensureBinding(ensureRequest(instanceId, 'different')),
    ).rejects.toBeInstanceOf(HetznerCredentialBindingMismatchError);
    expect((await lstat(paths.bindingPath)).nlink).toBe(2);
    const results = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        i % 2
          ? store.ensureBinding(ensureRequest(instanceId))
          : store.requireBinding(ensureRequest(instanceId)),
      ),
    );
    expect(results).toEqual(Array(16).fill(evidence));
    expect(await readdir(paths.directory)).toEqual(['binding.json']);
    await link(paths.bindingPath, temporary);
    await expect(store.removeBinding(evidence)).resolves.toBeUndefined();
    await expect(lstat(paths.directory)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it.each(['copy', 'wrong name', 'symlink', 'other link', 'unrelated'])(
    'rejects an unexpected %s without unlinking anything',
    async (kind) => {
      const { parent, root, store } = await makeFixture();
      const instanceId = deploymentInstanceId();
      const paths = bindingPaths(root, instanceId);
      const evidence = await store.ensureBinding(ensureRequest(instanceId));
      const temporary = join(
        paths.directory,
        `.binding.1.1.${evidence.bindingId}.tmp`,
      );
      if (kind === 'copy') {
        await writeFile(temporary, await readFile(paths.bindingPath), {
          mode: 0o600,
        });
      } else if (kind === 'wrong name') {
        await link(
          paths.bindingPath,
          join(paths.directory, `.binding.1.1.whcb1_${'a'.repeat(43)}.tmp`),
        );
      } else if (kind === 'symlink') {
        await symlink(paths.bindingPath, temporary);
      } else if (kind === 'other link') {
        await link(paths.bindingPath, join(parent, 'external'));
      } else {
        await writeFile(join(paths.directory, 'notes'), 'unrelated');
      }
      const before = await readdir(paths.directory);
      for (const operation of [
        () => store.ensureBinding(ensureRequest(instanceId)),
        () => store.requireBinding(ensureRequest(instanceId)),
        () => store.removeBinding(evidence),
      ]) {
        await expect(operation()).rejects.toBeInstanceOf(
          HetznerCredentialBindingInvalidError,
        );
        expect(await readdir(paths.directory)).toEqual(before);
      }
    },
  );

  it('does not publish over a malformed pre-link candidate', async () => {
    const { root, store } = await makeFixture();
    const instanceId = deploymentInstanceId();
    const paths = bindingPaths(root, instanceId);
    const evidence = await store.ensureBinding(ensureRequest(instanceId));
    const temporary = join(
      paths.directory,
      `.binding.1.1.${evidence.bindingId}.tmp`,
    );
    await rename(paths.bindingPath, temporary);
    await writeFile(temporary, 'sentinel');
    await expect(
      store.ensureBinding(ensureRequest(instanceId)),
    ).rejects.toBeInstanceOf(HetznerCredentialBindingInvalidError);
    expect(await readFile(temporary, 'utf8')).toBe('sentinel');
    await expect(lstat(paths.bindingPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('converges 24 synchronized same-token first binds to one durable winner', async () => {
    const randomSources = Array.from({ length: 24 }, (_unused, index) =>
      jest.fn(deterministicRandomBytes(21 + index)),
    );
    const fixture = await makeFixture({
      randomBytes: randomSources[0],
    });
    const stores = [
      fixture.store,
      ...Array.from({ length: randomSources.length - 1 }, (_unused, index) =>
        createHetznerCredentialBindingStore({
          root: fixture.root,
          randomBytes: randomSources[index + 1],
        }),
      ),
    ];
    const instanceId = deploymentInstanceId();
    /** @type {() => void} */
    let releaseStart = () => {};
    const start = new Promise((resolve) => {
      releaseStart = () => resolve(undefined);
    });
    const pending = stores.map(async (store) => {
      await start;
      return await store.ensureBinding(ensureRequest(instanceId));
    });
    releaseStart();
    const results = await Promise.all(pending);
    const [first] = results;

    expect(results).toHaveLength(stores.length);
    expect(
      results.every((result) => result.bindingId === first.bindingId),
    ).toBe(true);
    expect(
      randomSources.filter((randomSource) => randomSource.mock.calls.length > 0)
        .length,
    ).toBeGreaterThan(1);
    expect(
      await readdir(bindingPaths(fixture.root, instanceId).directory),
    ).toEqual([HETZNER_CREDENTIAL_BINDING_FILE_NAME]);
    expect(
      (await lstat(bindingPaths(fixture.root, instanceId).bindingPath)).nlink,
    ).toBe(1);
  });

  it('lets exactly one concurrent different-token bind win without leakage', async () => {
    const fixture = await makeFixture({
      randomBytes: deterministicRandomBytes(31),
    });
    const competing = createHetznerCredentialBindingStore({
      root: fixture.root,
      randomBytes: deterministicRandomBytes(32),
    });
    const instanceId = deploymentInstanceId();
    const firstToken = 'hcloud-first-concurrent-token-sentinel';
    const secondToken = 'hcloud-second-concurrent-token-sentinel';
    const outcomes = await Promise.allSettled([
      fixture.store.ensureBinding(ensureRequest(instanceId, firstToken)),
      competing.ensureBinding(ensureRequest(instanceId, secondToken)),
    ]);
    const winnerIndex = outcomes.findIndex(
      (outcome) => outcome.status === 'fulfilled',
    );
    const winner = outcomes[winnerIndex];
    const rejected = outcomes.filter(
      (outcome) => outcome.status === 'rejected',
    );

    expect(
      outcomes.filter((outcome) => outcome.status === 'fulfilled'),
    ).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(
      HetznerCredentialBindingMismatchError,
    );
    expect(String(rejected[0].reason)).not.toContain(firstToken);
    expect(String(rejected[0].reason)).not.toContain(secondToken);
    if (!winner || winner.status !== 'fulfilled') {
      throw new Error('expected one concurrent winner');
    }
    const winnerToken = winnerIndex === 0 ? firstToken : secondToken;
    const loserToken = winnerIndex === 0 ? secondToken : firstToken;
    await expect(
      fixture.store.ensureBinding(ensureRequest(instanceId, winnerToken)),
    ).resolves.toEqual(winner.value);
    await expect(
      fixture.store.ensureBinding(ensureRequest(instanceId, loserToken)),
    ).rejects.toBeInstanceOf(HetznerCredentialBindingMismatchError);
  });

  it('removes only exact evidence, leaves the root private, and is idempotent', async () => {
    const fixture = await makeFixture({
      randomBytes: deterministicRandomBytes(41),
    });
    const instanceId = deploymentInstanceId();
    const paths = bindingPaths(fixture.root, instanceId);
    const evidence = await fixture.store.ensureBinding(
      ensureRequest(instanceId),
    );
    const wrongEvidence = {
      ...evidence,
      bindingId: createDomainSeparatedSha256Id({
        domain: 'wharfie:test-wrong-credential-binding:v1',
        prefix: 'whcb1',
        payload: 'wrong',
      }),
    };

    await expect(
      fixture.store.removeBinding(wrongEvidence),
    ).rejects.toBeInstanceOf(HetznerCredentialBindingMismatchError);
    await expect(lstat(paths.bindingPath)).resolves.toBeDefined();

    await expect(
      fixture.store.removeBinding(evidence),
    ).resolves.toBeUndefined();
    await expect(lstat(paths.directory)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect((await lstat(fixture.root)).mode & 0o777).toBe(0o700);
    await expect(
      fixture.store.removeBinding(evidence),
    ).resolves.toBeUndefined();

    const rebound = await fixture.store.ensureBinding(
      ensureRequest(instanceId),
    );
    expect(rebound.bindingId).not.toBe(evidence.bindingId);
  });

  it('does not create state when idempotently removing an absent binding', async () => {
    const { root, store } = await makeFixture();
    const evidence = Object.freeze({
      schemaVersion: 1,
      kind: HETZNER_CREDENTIAL_BINDING_EVIDENCE_KIND,
      deploymentInstanceId: deploymentInstanceId(),
      bindingId: createDomainSeparatedSha256Id({
        domain: 'wharfie:test-absent-credential-binding:v1',
        prefix: 'whcb1',
        payload: 'absent',
      }),
    });

    await expect(store.removeBinding(evidence)).resolves.toBeUndefined();
    await expect(lstat(root)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('finishes an interrupted removal from an empty private directory', async () => {
    const { root, store } = await makeFixture();
    const instanceId = deploymentInstanceId();
    const paths = bindingPaths(root, instanceId);
    const evidence = await store.ensureBinding(ensureRequest(instanceId));
    await unlink(paths.bindingPath);

    await expect(store.removeBinding(evidence)).resolves.toBeUndefined();
    await expect(lstat(paths.directory)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('refuses unexpected directory entries before removing anything', async () => {
    const { root, store } = await makeFixture();
    const instanceId = deploymentInstanceId();
    const paths = bindingPaths(root, instanceId);
    const evidence = await store.ensureBinding(ensureRequest(instanceId));
    await writeFile(join(paths.directory, 'unexpected'), 'unrelated', {
      mode: 0o600,
    });

    await expect(store.removeBinding(evidence)).rejects.toBeInstanceOf(
      HetznerCredentialBindingInvalidError,
    );
    await expect(lstat(paths.bindingPath)).resolves.toBeDefined();
  });

  it('strictly validates removal evidence without exposing extra data', async () => {
    const { store } = await makeFixture();
    const instanceId = deploymentInstanceId();
    const evidence = await store.ensureBinding(ensureRequest(instanceId));
    const sentinel = 'secret-removal-extra-that-must-not-appear';
    let thrown;
    try {
      await store.removeBinding({ ...evidence, token: sentinel });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(TypeError);
    expect(String(thrown)).not.toContain(sentinel);
    expect(validateHetznerCredentialBindingEvidence(evidence)).toEqual(
      evidence,
    );
  });
});
