/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs, { existsSync, promises as fsp } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { inspect } from 'node:util';
import JSZip from 'jszip';
import { c } from 'tar';

import NodeBinary from '../../../src/core/resources/builds/node-binary.js';

const ORIGINAL_BINARIES_DIR = NodeBinary.BINARIES_DIR;
const ORIGINAL_TEMP_DIR = NodeBinary.TEMP_DIR;
const { IDLE_TIMEOUT_MS, TEXT_TIMEOUT_MS } = NodeBinary;
const INDEX_URL = 'https://nodejs.org/dist/index.json';
const ARCHIVE_URL =
  'https://nodejs.org/dist/v24.13.1/node-v24.13.1-linux-x64.tar.gz';
const TEST_VERSION = 'v24.13.1';
const LINUX_ARCHIVE_FILE_NAME = 'node-v24.13.1-linux-x64.tar.gz';

function makeLinuxVersionMetadata(files = ['linux-x64']) {
  return {
    version: TEST_VERSION,
    date: '2026-01-01',
    files,
    npm: '11.10.0',
    v8: '13.6',
    uv: '1.50.0',
    zlib: '1.3.0',
    openssl: '3.4.0',
    modules: '137',
    lts: 'Jod',
    security: 'false',
  };
}

function setLinuxVersionMetadata() {
  NodeBinary.versions = [makeLinuxVersionMetadata()];
}

/**
 * @param {string | NodeJS.ArrayBufferView} value - Value to hash.
 * @returns {string} - SHA-256 digest.
 */
function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * @param {(progress: {version: string, downloadedBytes: number, totalBytes: number|null}) => unknown} [onDownloadProgress]
 */
function makeLinuxBinary(onDownloadProgress) {
  return new NodeBinary({
    name: 'node-linux',
    onDownloadProgress,
    properties: {
      version: '24.13.1',
      platform: 'linux',
      architecture: 'x64',
    },
  });
}

/** @param {'linux'|'win32'} [platform] */
async function createExtractionFixture(platform = 'linux') {
  const root = await fsp.mkdtemp(
    path.join(os.tmpdir(), 'wharfie-node-extraction-'),
  );
  NodeBinary.versions = [
    makeLinuxVersionMetadata(['linux-x64', 'win-x64-zip']),
  ];
  NodeBinary.BINARIES_DIR = path.join(root, 'cache');
  NodeBinary.TEMP_DIR = path.join(root, 'downloads');
  await fsp.mkdir(NodeBinary.TEMP_DIR);
  const binary = new NodeBinary({
    name: 'node-extraction',
    properties: { version: '24.13.1', platform, architecture: 'x64' },
  });
  const binaryPath = await binary.getBinaryPath();
  const fileName = await binary.getOfficialArchiveFileName();
  const archivePath = path.join(NodeBinary.TEMP_DIR, fileName);
  const bytes = Buffer.from('complete verified node binary');
  if (platform === 'win32') {
    const zip = new JSZip();
    zip.file('node-v24.13.1-win-x64/node.exe', bytes);
    await fsp.writeFile(
      archivePath,
      await zip.generateAsync({ type: 'nodebuffer' }),
    );
  } else {
    const source = path.join(root, 'source');
    const relative = 'node-v24.13.1-linux-x64/bin/node';
    await fsp.mkdir(path.dirname(path.join(source, relative)), {
      recursive: true,
    });
    await fsp.writeFile(path.join(source, relative), bytes, { mode: 0o755 });
    await c({ cwd: source, gzip: true, file: archivePath }, [
      'node-v24.13.1-linux-x64',
    ]);
  }
  const archive = {
    path: archivePath,
    fileName,
    sha256: sha256(await fsp.readFile(archivePath)),
    version: TEST_VERSION,
  };
  const previous = Buffer.from('previous verified cache entry');
  await fsp.writeFile(binaryPath, previous);
  await binary.writeIntegrityReceipt(
    { ...archive, sha256: sha256('prior archive') },
    binaryPath,
  );
  const receiptPath = await binary.getIntegrityReceiptPath(binaryPath);
  const previousReceipt = await fsp.readFile(receiptPath);
  const unrelated = await fsp.mkdtemp(
    path.join(NodeBinary.BINARIES_DIR, '.node-extract-'),
  );
  await fsp.writeFile(path.join(unrelated, 'another-invocation'), 'untouched');
  return {
    root,
    binary,
    binaryPath,
    receiptPath,
    archive,
    bytes,
    previous,
    previousReceipt,
    unrelated,
  };
}

/** @type {Array<() => void>} */
const stopServers = [];

/**
 * Send this file's nodejs.org requests to a real local HTTP server.
 * @param {http.RequestListener} handler
 */
async function serveNodeDownloads(handler) {
  const server = http.createServer(handler).listen(0, '127.0.0.1');
  stopServers.push(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, 'listening');
  const { port } = /** @type {net.AddressInfo} */ (server.address());
  const redirect = (
    /** @type {string} */ url,
    /** @type {[http.RequestOptions, (response: http.IncomingMessage) => void]} */ ...args
  ) => http.get(`http://127.0.0.1:${port}${new URL(url).pathname}`, ...args);
  jest
    .spyOn(https, 'get')
    .mockImplementation(/** @type {typeof https.get} */ (redirect));
  return server;
}

/** @param {http.ServerResponse} res */
function sendIndex(res) {
  res.end(JSON.stringify([makeLinuxVersionMetadata()]));
}

/**
 * Start a body that promises more than it sends.
 * @param {http.ServerResponse} res
 * @param {string} [type]
 */
function sendPartOfBody(res, type = 'application/gzip') {
  res.writeHead(200, { 'content-type': type, 'content-length': '100' });
  res.write('[');
}

/** @param {http.ServerResponse} res */
function dropBody(res) {
  sendPartOfBody(res);
  setImmediate(() => res.destroy());
}

describe('NodeBinary', () => {
  afterEach(() => {
    for (const stop of stopServers.splice(0)) stop();
    Object.assign(NodeBinary, { IDLE_TIMEOUT_MS, TEXT_TIMEOUT_MS });
    NodeBinary.versions = undefined;
    NodeBinary.BINARIES_DIR = ORIGINAL_BINARIES_DIR;
    NodeBinary.TEMP_DIR = ORIGINAL_TEMP_DIR;
    jest.restoreAllMocks();
  });

  it('builds platform-specific download URLs from cached index metadata', async () => {
    NodeBinary.versions = [
      {
        version: 'v24.13.1',
        date: '2026-01-01',
        files: ['osx-arm64-tar', 'win-x64-zip'],
        npm: '11.10.0',
        v8: '13.6',
        uv: '1.50.0',
        zlib: '1.3.0',
        openssl: '3.4.0',
        modules: '137',
        lts: 'Jod',
        security: 'false',
      },
    ];

    const macBinary = new NodeBinary({
      name: 'node-mac',
      properties: {
        version: '24.13',
        platform: 'darwin',
        architecture: 'arm64',
      },
    });
    const winBinary = new NodeBinary({
      name: 'node-win',
      properties: {
        version: '24.13',
        platform: 'win32',
        architecture: 'x64',
      },
    });

    await expect(macBinary.getUrl()).resolves.toBe(
      'https://nodejs.org/dist/v24.13.1/node-v24.13.1-darwin-arm64.tar.gz',
    );
    await expect(winBinary.getUrl()).resolves.toBe(
      'https://nodejs.org/dist/v24.13.1/node-v24.13.1-win-x64.zip',
    );
    await expect(macBinary.getChecksumsUrl()).resolves.toBe(
      'https://nodejs.org/dist/v24.13.1/SHASUMS256.txt',
    );
    expect(NodeBinary.resolveTargetSpec('win32', 'ia32')).toEqual({
      token: 'win',
      normPlatform: 'win',
      normArch: 'x86',
      ext: '.zip',
      packagingKey: 'zip',
      isWin: true,
      isMac: false,
    });
    expect(NodeBinary.candidateFilesKeys('osx', 'arm64', 'tar')).toEqual([
      'osx-arm64-tar',
      'osx-arm64',
    ]);
  });

  it('does not resolve an exact patch request to a longer prefix match', async () => {
    NodeBinary.versions = [
      {
        version: 'v24.13.10',
        date: '2026-02-01',
        files: ['linux-x64'],
        npm: '11.10.0',
        v8: '13.6',
        uv: '1.50.0',
        zlib: '1.3.0',
        openssl: '3.4.0',
        modules: '137',
        lts: 'Jod',
        security: 'false',
      },
      {
        version: 'v24.13.1',
        date: '2026-01-01',
        files: ['linux-x64'],
        npm: '11.10.0',
        v8: '13.6',
        uv: '1.50.0',
        zlib: '1.3.0',
        openssl: '3.4.0',
        modules: '137',
        lts: 'Jod',
        security: 'false',
      },
    ];

    await expect(makeLinuxBinary().getExactVersion()).resolves.toBe('v24.13.1');
  });

  /** @type {Array<[string, http.RequestListener, string]>} */
  const badIndexes = [
    [
      'an error page that never ends',
      (_req, res) => {
        res.writeHead(503);
        res.write('<h1>Body text</h1>');
      },
      `Download failed (HTTP 503): ${INDEX_URL}`,
    ],
    [
      'a dropped body',
      (_req, res) => dropBody(res),
      `Download failed (aborted ECONNRESET): ${INDEX_URL}`,
    ],
    [
      'a dropped chunked body',
      (_req, res) => {
        res.write('[');
        setImmediate(() => res.destroy());
      },
      `Download failed (aborted ECONNRESET): ${INDEX_URL}`,
    ],
    [
      'no response before the connection closes',
      (_req, res) => res.destroy(),
      `Download failed (socket hang up ECONNRESET): ${INDEX_URL}`,
    ],
    [
      'headers that never arrive',
      () => {},
      `Download failed (no data for 50ms): ${INDEX_URL}`,
    ],
    [
      'a body that stalls',
      (_req, res) => sendPartOfBody(res),
      `Download failed (no data for 50ms): ${INDEX_URL}`,
    ],
    [
      'a page that is not JSON',
      (_req, res) => res.end('<h1>Body text</h1>'),
      `Invalid Node.js release index: ${INDEX_URL}`,
    ],
    [
      'an empty list',
      (_req, res) => res.end('[]'),
      `Invalid Node.js release index: ${INDEX_URL}`,
    ],
    [
      'a release without files',
      (_req, res) => res.end('[{"version":"v24.13.1"}]'),
      `Invalid Node.js release index: ${INDEX_URL}`,
    ],
    [
      'an invalid file entry',
      (_req, res) => res.end('[{"version":"v24.13.1","files":[null]}]'),
      `Invalid Node.js release index: ${INDEX_URL}`,
    ],
    [
      'oversized chunked metadata',
      (_req, res) => res.write(Buffer.alloc(16 * 1024 * 1024 + 1, 32)),
      `Download failed (metadata exceeds 16 MiB): ${INDEX_URL}`,
    ],
  ];

  it.each(badIndexes)(
    'rejects an index with %s, then fetches it again',
    async (_name, respond, message) => {
      let requests = 0;
      /** @type {Promise<unknown> | undefined} */
      let closed;
      await serveNodeDownloads((req, res) => {
        if (++requests > 1) {
          sendIndex(res);
          return;
        }
        closed = once(res, 'close');
        respond(req, res);
      });
      if (message.includes('no data')) NodeBinary.IDLE_TIMEOUT_MS = 50;

      const error = await NodeBinary.getVersions().catch((reason) => reason);
      expect(error.message).toBe(message);
      // The CLI prints the causes too.
      expect(inspect(error)).not.toContain('Body text');
      await closed;

      NodeBinary.IDLE_TIMEOUT_MS = IDLE_TIMEOUT_MS;
      const versions = [makeLinuxVersionMetadata()];
      await expect(NodeBinary.getVersions()).resolves.toEqual(versions);
      await expect(NodeBinary.getVersions()).resolves.toEqual(versions);
      expect(requests).toBe(2);
    },
  );

  it('ends a response that keeps trickling at the overall limit', async () => {
    /** @type {Promise<unknown> | undefined} */
    let closed;
    await serveNodeDownloads((_req, res) => {
      const trickle = setInterval(() => res.write(' '), 10);
      closed = once(res, 'close').finally(() => clearInterval(trickle));
    });
    NodeBinary.TEXT_TIMEOUT_MS = 200;

    await expect(NodeBinary.getVersions()).rejects.toThrow(
      `Download failed (timed out after 200ms): ${INDEX_URL}`,
    );
    await closed;
  });

  it('fails when the overall limit passes before the reader finishes', async () => {
    await serveNodeDownloads((_req, res) => res.end('body'));

    await expect(
      NodeBinary.request(INDEX_URL, 100, () => sleep(200, 'part of a body')),
    ).rejects.toThrow(`Download failed (timed out after 100ms): ${INDEX_URL}`);
  });

  it.each(['direct TLS', 'proxy CONNECT', 'proxied TLS', 'rejected proxy'])(
    'closes the connection after a failed handshake: %s',
    async (route) => {
      /** @type {Promise<unknown> | undefined} */
      let closed;
      const server = net.createServer((socket) => {
        closed = once(socket, 'close');
        stopServers.push(() => socket.destroy());
        socket.on('data', (data) => {
          if (String(data).startsWith('CONNECT ')) {
            if (route === 'proxy CONNECT') return;
            socket.write(
              route === 'rejected proxy'
                ? 'HTTP/1.1 403 Private proxy message\r\n\r\n'
                : 'HTTP/1.1 200 OK\r\n\r\n',
            );
          }
        });
      });
      stopServers.push(() => server.close());
      await once(server.listen(0, '127.0.0.1'), 'listening');
      const { port } = /** @type {net.AddressInfo} */ (server.address());
      if (route !== 'direct TLS') {
        const HTTPS_PROXY = `http://127.0.0.1:${port}`;
        jest.replaceProperty(
          https,
          'globalAgent',
          new https.Agent({ proxyEnv: { HTTPS_PROXY } }),
        );
      }
      NodeBinary.IDLE_TIMEOUT_MS = 500;
      NodeBinary.TEXT_TIMEOUT_MS = 2_000;

      const url = `https://127.0.0.1:${port}/`;
      const error = await NodeBinary.fetchText(url).catch((reason) => reason);
      const detail =
        route === 'rejected proxy'
          ? 'proxy tunnel failed'
          : 'no data for 500ms';
      expect(error.message).toBe(`Download failed (${detail}): ${url}`);
      expect(inspect(error)).not.toContain('Private proxy message');
      expect(closed).toBeDefined();
      await closed;
    },
  );

  it('lets a slow archive take longer than the idle limit', async () => {
    await serveNodeDownloads(async (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/gzip' });
      for (const part of ['slow ', 'but ', 'steady ', 'archive']) {
        res.write(part);
        await sleep(400);
      }
      res.end();
    });
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wharfie-slow-'));
    const destination = path.join(root, 'node.tar.gz');
    NodeBinary.IDLE_TIMEOUT_MS = 1_000;
    try {
      await makeLinuxBinary().downloadUrlToFile(ARCHIVE_URL, destination);
      await expect(fsp.readFile(destination, 'utf8')).resolves.toBe(
        'slow but steady archive',
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  /** @type {Array<[string, http.RequestListener, string]>} */
  const badArchives = [
    [
      'is dropped',
      (_req, res) => dropBody(res),
      `Download failed (aborted ECONNRESET): ${ARCHIVE_URL}`,
    ],
    [
      'stalls',
      (_req, res) => sendPartOfBody(res),
      `Download failed (no data for 50ms): ${ARCHIVE_URL}`,
    ],
    [
      'is an unfinished web page',
      (_req, res) => sendPartOfBody(res, 'text/html'),
      `Download failed (unexpected content-type 'text/html'): ${ARCHIVE_URL}`,
    ],
    [
      'has the wrong checksum',
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/gzip' });
        res.end('other bytes');
      },
      'Node.js archive checksum mismatch',
    ],
  ];

  it.each(badArchives)(
    'leaves no files or connection behind when an archive %s',
    async (_name, respond, message) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wharfie-bad-'));
      NodeBinary.TEMP_DIR = root;
      /** @type {Promise<unknown> | undefined} */
      let closed;
      await serveNodeDownloads((req, res) => {
        if (req.url?.endsWith('index.json')) {
          sendIndex(res);
        } else if (req.url?.endsWith('SHASUMS256.txt')) {
          // From here on, only the archive request is left to time out.
          if (message.includes('no data')) NodeBinary.IDLE_TIMEOUT_MS = 50;
          res.end(`${'0'.repeat(64)}  ${LINUX_ARCHIVE_FILE_NAME}\n`);
        } else {
          closed = once(res, 'close');
          respond(req, res);
        }
      });
      try {
        await expect(makeLinuxBinary().download()).rejects.toThrow(message);
        await expect(fsp.readdir(root)).resolves.toEqual([]);
        await closed;
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
  );

  it('closes the connection and keeps the cause when a progress observer throws', async () => {
    /** @type {Promise<unknown> | undefined} */
    let closed;
    await serveNodeDownloads((_req, res) => {
      closed = once(res, 'close');
      sendPartOfBody(res);
    });
    const failure = new Error('observer failed');
    const binary = makeLinuxBinary(() => {
      throw failure;
    });

    await expect(
      binary.downloadUrlToFile(ARCHIVE_URL, 'unused'),
    ).rejects.toMatchObject({
      message: `Download failed (observer failed): ${ARCHIVE_URL}`,
      cause: failure,
    });
    await closed;
  });

  it('does not close a reused connection when the archive file fails late', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wharfie-late-'));
    let connections = 0;
    /** @type {() => void} */
    let finishOther = () => {};
    const server = await serveNodeDownloads((req, res) => {
      if (req.url === '/other') {
        res.write('still ');
        finishOther = () => res.end('open');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/gzip' });
      res.end('archive');
    });
    server.on('connection', () => connections++);
    /** @type {http.IncomingMessage | undefined} */
    let other;
    const close = fs.close;
    jest.spyOn(fs, 'close').mockImplementationOnce((fd, callback) => {
      close(fd, async () => {
        // The archive has arrived, so its connection can serve this request.
        const request = https.get('https://nodejs.org/other', {});
        [other] = await once(request, 'response');
        callback?.(new Error('disk failed'));
      });
    });
    try {
      await expect(
        makeLinuxBinary().downloadUrlToFile(
          ARCHIVE_URL,
          path.join(root, 'node.tar.gz'),
        ),
      ).rejects.toThrow(`Download failed (disk failed): ${ARCHIVE_URL}`);
      finishOther();
      if (!other) throw new Error('Expected a second response.');
      await expect(text(other)).resolves.toBe('still open');
      expect(connections).toBe(1);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('recovers when the index, checksums and archive each fail once', async () => {
    jest.spyOn(console, 'trace').mockImplementation(() => {});
    const { root, binary, binaryPath, archive, bytes } =
      await createExtractionFixture();
    const archiveBytes = await fsp.readFile(archive.path);
    await fsp.rm(archive.path);
    await binary.removeCachedBinary();
    NodeBinary.versions = undefined;
    /** @type {string[]} */
    const requests = [];
    await serveNodeDownloads((req, res) => {
      const name = path.basename(String(req.url));
      const failed = requests.includes(name);
      requests.push(name);
      if (!failed) {
        dropBody(res);
      } else if (name === 'index.json') {
        sendIndex(res);
      } else if (name === 'SHASUMS256.txt') {
        res.end(`${archive.sha256}  ${archive.fileName}\n`);
      } else {
        res.writeHead(200, { 'content-type': 'application/gzip' });
        res.end(archiveBytes);
      }
    });
    binary._MAX_RETRY_TIMEOUT_SECONDS = 0;
    try {
      await binary.reconcile();
      expect(requests).toEqual([
        'index.json',
        'index.json',
        'SHASUMS256.txt',
        'SHASUMS256.txt',
        archive.fileName,
        'SHASUMS256.txt',
        archive.fileName,
      ]);
      await expect(fsp.readFile(binaryPath)).resolves.toEqual(bytes);
      await expect(binary.validateCachedBinary()).resolves.toBe(true);
      await expect(fsp.readdir(NodeBinary.TEMP_DIR)).resolves.toEqual([]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('reports bounded byte progress while streaming a Node archive', async () => {
    setLinuxVersionMetadata();
    const tmpRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-node-download-progress-'),
    );
    const destinationPath = path.join(tmpRoot, 'node.tar.gz');
    const chunks = Array.from({ length: 5 }, () => Buffer.alloc(600 * 1024));
    const totalBytes = chunks.reduce((total, chunk) => total + chunk.length, 0);
    const onDownloadProgress = jest.fn();
    const binary = makeLinuxBinary(onDownloadProgress);
    const response = /** @type {http.IncomingMessage} */ (
      Object.assign(Readable.from(chunks), {
        headers: {
          'content-type': 'application/gzip',
          'content-length': String(totalBytes),
        },
      })
    );

    try {
      await binary.writeArchive(response, destinationPath);

      await expect(fsp.stat(destinationPath)).resolves.toMatchObject({
        size: totalBytes,
      });
      expect(
        onDownloadProgress.mock.calls.map(([progress]) => progress),
      ).toEqual([
        { version: TEST_VERSION, downloadedBytes: 0, totalBytes },
        { version: TEST_VERSION, downloadedBytes: 1_228_800, totalBytes },
        { version: TEST_VERSION, downloadedBytes: 2_457_600, totalBytes },
        { version: TEST_VERSION, downloadedBytes: 3_072_000, totalBytes },
      ]);
    } finally {
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it.each([
    ['24.13.1', 'v24.13.1'],
    ['v24.13.1', 'v24.13.1'],
    ['24.13.1-rc.1', 'v24.13.1-rc.1'],
    ['24.13.1+build.7', 'v24.13.1+build.7'],
  ])(
    'resolves the exact literal %s locally as %s',
    async (requestedVersion, exactVersion) => {
      const getVersions = jest.spyOn(NodeBinary, 'getVersions');
      const binary = new NodeBinary({
        name: 'node-linux',
        properties: {
          version: requestedVersion,
          platform: 'linux',
          architecture: 'x64',
        },
      });

      await expect(binary.getExactVersion()).resolves.toBe(exactVersion);
      expect(getVersions).not.toHaveBeenCalled();
    },
  );

  it('uses the release catalog to resolve a partial version', async () => {
    const getVersions = jest
      .spyOn(NodeBinary, 'getVersions')
      .mockResolvedValue([makeLinuxVersionMetadata()]);
    const binary = new NodeBinary({
      name: 'node-linux',
      properties: {
        version: '24.13',
        platform: 'linux',
        architecture: 'x64',
      },
    });

    await expect(binary.getExactVersion()).resolves.toBe(TEST_VERSION);
    expect(getVersions).toHaveBeenCalledTimes(1);
  });

  it('rejects an unsafe exact-looking suffix through the release catalog', async () => {
    const getVersions = jest
      .spyOn(NodeBinary, 'getVersions')
      .mockResolvedValue([]);
    const binary = new NodeBinary({
      name: 'node-linux',
      properties: {
        version: '24.13.1-../../escape',
        platform: 'linux',
        architecture: 'x64',
      },
    });

    await expect(binary.getBinaryName()).rejects.toThrow(
      'No Node.js version found for 24.13.1-../../escape',
    );
    expect(getVersions).toHaveBeenCalledTimes(1);
    expect(binary.has('binaryPath')).toBe(false);
  });

  it('reuses an exact cached binary offline without querying the release catalog', async () => {
    const tmpRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-node-cache-offline-'),
    );
    const binaryBytes = Buffer.from('cached verified node');
    NodeBinary.BINARIES_DIR = path.join(tmpRoot, 'binaries');
    NodeBinary.TEMP_DIR = path.join(tmpRoot, 'extracts');

    const binary = makeLinuxBinary();
    const binaryPath = await binary.getBinaryPath();
    const receiptPath = await binary.getIntegrityReceiptPath(binaryPath);
    await fsp.writeFile(binaryPath, binaryBytes);
    await fsp.writeFile(
      receiptPath,
      `${JSON.stringify({
        version: 1,
        target: {
          nodeVersion: TEST_VERSION,
          platform: 'linux',
          architecture: 'x64',
        },
        archive: {
          fileName: LINUX_ARCHIVE_FILE_NAME,
          sha256: 'a'.repeat(64),
        },
        binary: {
          sha256: sha256(binaryBytes),
          size: binaryBytes.length,
        },
      })}\n`,
      'utf8',
    );
    const getVersions = jest
      .spyOn(NodeBinary, 'getVersions')
      .mockRejectedValue(new Error('offline'));
    const download = jest.spyOn(binary, 'download');

    try {
      await expect(binary._reconcile()).resolves.toBeUndefined();
      expect(getVersions).not.toHaveBeenCalled();
      expect(download).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('keeps catalog target validation on an exact cache miss', async () => {
    const tmpRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-node-cache-miss-'),
    );
    NodeBinary.BINARIES_DIR = path.join(tmpRoot, 'binaries');
    NodeBinary.TEMP_DIR = path.join(tmpRoot, 'extracts');

    const getVersions = jest
      .spyOn(NodeBinary, 'getVersions')
      .mockResolvedValue([makeLinuxVersionMetadata([])]);
    const binary = makeLinuxBinary();
    const downloadUrlToFile = jest.spyOn(binary, 'downloadUrlToFile');

    try {
      await expect(binary._reconcile()).rejects.toThrow(
        'does not publish binaries for linux-x64',
      );
      expect(getVersions).toHaveBeenCalledTimes(1);
      expect(downloadUrlToFile).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('extracts a local unix node archive without downloading anything', async () => {
    const tmpRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-node-binary-'),
    );
    const archivePath = path.join(tmpRoot, 'node-v24.13.1-linux-x64.tar.gz');
    const archiveRoot = path.join(tmpRoot, 'node-v24.13.1-linux-x64');
    const archiveBinaryPath = path.join(archiveRoot, 'bin', 'node');

    await fsp.mkdir(path.dirname(archiveBinaryPath), { recursive: true });
    await fsp.writeFile(archiveBinaryPath, 'fake node binary\n', 'utf8');
    await c(
      {
        cwd: tmpRoot,
        gzip: true,
        file: archivePath,
      },
      ['node-v24.13.1-linux-x64'],
    );

    const binary = new NodeBinary({
      name: 'node-linux',
      properties: {
        version: '24.13',
        platform: 'linux',
        architecture: 'x64',
      },
    });

    const extractedBinaryPath = await binary.extractUnixTar(archivePath);

    await expect(fsp.readFile(extractedBinaryPath, 'utf8')).resolves.toEqual(
      'fake node binary\n',
    );
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it.each(['linux', 'win32'])(
    'publishes %s extraction atomically when downloads and the cache are on different filesystems',
    async (platform) => {
      const fixture = await createExtractionFixture(
        /** @type {'linux'|'win32'} */ (platform),
      );
      const rename = fsp.rename.bind(fsp);
      let staging = '';
      jest
        .spyOn(fsp, 'rename')
        .mockImplementation(async (source, destination) => {
          // Model the Ubuntu runner's separate /tmp and /home mounts at the
          // actual filesystem rename boundary while exercising real extraction.
          if (
            String(source).startsWith(`${NodeBinary.TEMP_DIR}${path.sep}`) &&
            String(destination).startsWith(
              `${NodeBinary.BINARIES_DIR}${path.sep}`,
            )
          ) {
            throw Object.assign(new Error('cross-device link not permitted'), {
              code: 'EXDEV',
            });
          }
          if (destination === fixture.binaryPath) {
            staging = path.join(
              NodeBinary.BINARIES_DIR,
              path
                .relative(NodeBinary.BINARIES_DIR, String(source))
                .split(path.sep)[0],
            );
            expect(path.basename(staging)).toMatch(/^\.node-extract-/);
            expect((await fsp.stat(staging)).mode & 0o777).toBe(0o700);
            await expect(fsp.readFile(fixture.binaryPath)).resolves.toEqual(
              fixture.previous,
            );
            await expect(fsp.readFile(fixture.receiptPath)).resolves.toEqual(
              fixture.previousReceipt,
            );
            await expect(fsp.readFile(source)).resolves.toEqual(fixture.bytes);
          }
          return rename(source, destination);
        });
      try {
        await fixture.binary.extract(fixture.archive);
        await expect(fsp.readFile(fixture.binaryPath)).resolves.toEqual(
          fixture.bytes,
        );
        await expect(fixture.binary.validateCachedBinary()).resolves.toBe(true);
        expect(staging).not.toBe('');
        expect(existsSync(staging)).toBe(false);
        expect(existsSync(fixture.archive.path)).toBe(false);
        await expect(
          fsp.readFile(
            path.join(fixture.unrelated, 'another-invocation'),
            'utf8',
          ),
        ).resolves.toBe('untouched');
        if (platform === 'linux') {
          // Both fixture creation and extraction honor a private build umask.
          expect((await fsp.stat(fixture.binaryPath)).mode & 0o111).toBe(
            0o111 & ~process.umask(),
          );
        }
      } finally {
        await fsp.rm(fixture.root, { recursive: true, force: true });
      }
    },
  );

  it.each(['extraction', 'publication', 'receipt'])(
    'cleans only owned staging after %s failure and retains any unpublished cache entry',
    async (failureAt) => {
      const fixture = await createExtractionFixture();
      const failure = Object.assign(new Error(`${failureAt} failed`), {
        code: 'EIO',
      });
      if (failureAt === 'extraction') {
        jest
          .spyOn(fixture.binary, 'extractUnixTar')
          .mockImplementation(async (_archive, staging) => {
            await fsp.writeFile(
              path.join(/** @type {string} */ (staging), 'partial-node'),
              'partial',
            );
            throw failure;
          });
      } else if (failureAt === 'publication') {
        const rename = fsp.rename.bind(fsp);
        jest
          .spyOn(fsp, 'rename')
          .mockImplementation(async (source, destination) => {
            if (destination === fixture.binaryPath) throw failure;
            return rename(source, destination);
          });
      } else {
        jest
          .spyOn(fixture.binary, 'writeIntegrityReceipt')
          .mockRejectedValue(failure);
      }
      try {
        await expect(fixture.binary.extract(fixture.archive)).rejects.toBe(
          failure,
        );
        if (failureAt === 'receipt') {
          expect(existsSync(fixture.binaryPath)).toBe(false);
          expect(existsSync(fixture.receiptPath)).toBe(false);
        } else {
          await expect(fsp.readFile(fixture.binaryPath)).resolves.toEqual(
            fixture.previous,
          );
          await expect(fsp.readFile(fixture.receiptPath)).resolves.toEqual(
            fixture.previousReceipt,
          );
          await expect(fixture.binary.validateCachedBinary()).resolves.toBe(
            true,
          );
        }
        expect(existsSync(fixture.archive.path)).toBe(false);
        expect(
          (await fsp.readdir(NodeBinary.BINARIES_DIR)).filter((entry) =>
            entry.startsWith('.node-extract-'),
          ),
        ).toEqual([path.basename(fixture.unrelated)]);
        await expect(
          fsp.readFile(
            path.join(fixture.unrelated, 'another-invocation'),
            'utf8',
          ),
        ).resolves.toBe('untouched');
      } finally {
        await fsp.rm(fixture.root, { recursive: true, force: true });
      }
    },
  );

  it('accepts an archive only when its bytes match the official checksum entry', async () => {
    const tmpRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-node-download-good-'),
    );
    const archiveBytes = Buffer.from('verified archive bytes');
    const expectedChecksum = sha256(archiveBytes);
    setLinuxVersionMetadata();
    NodeBinary.TEMP_DIR = path.join(tmpRoot, 'extracts');

    const binary = makeLinuxBinary();
    const fetchText = jest
      .spyOn(NodeBinary, 'fetchText')
      .mockResolvedValue(
        `${'0'.repeat(64)}  unrelated.tar.gz\n${expectedChecksum}  ${LINUX_ARCHIVE_FILE_NAME}\n`,
      );
    jest
      .spyOn(binary, 'downloadUrlToFile')
      .mockImplementation(async (_url, destinationPath) => {
        await fsp.writeFile(destinationPath, archiveBytes);
      });

    try {
      const downloaded = await binary.download();

      expect(downloaded).toEqual({
        path: path.join(NodeBinary.TEMP_DIR, 'node-v24.13.1-linux-x64.tar.gz'),
        fileName: LINUX_ARCHIVE_FILE_NAME,
        sha256: expectedChecksum,
        version: TEST_VERSION,
      });
      await expect(fsp.readFile(downloaded.path)).resolves.toEqual(
        archiveBytes,
      );
      expect(fetchText).toHaveBeenCalledWith(
        'https://nodejs.org/dist/v24.13.1/SHASUMS256.txt',
      );
    } finally {
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('removes a mismatched temporary download and never exposes it at the final archive path', async () => {
    const tmpRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-node-download-mismatch-'),
    );
    const expectedBytes = Buffer.from('expected archive bytes');
    const mismatchedBytes = Buffer.from('corrupted archive bytes');
    setLinuxVersionMetadata();
    NodeBinary.TEMP_DIR = path.join(tmpRoot, 'extracts');

    const binary = makeLinuxBinary();
    jest
      .spyOn(NodeBinary, 'fetchText')
      .mockResolvedValue(
        `${sha256(expectedBytes)}  ${LINUX_ARCHIVE_FILE_NAME}\n`,
      );
    jest
      .spyOn(binary, 'downloadUrlToFile')
      .mockImplementation(async (_url, destinationPath) => {
        await fsp.writeFile(destinationPath, mismatchedBytes);
      });

    try {
      const finalArchivePath = await binary.getArchivePath();
      await expect(binary.download()).rejects.toThrow(
        /archive checksum mismatch/i,
      );
      expect(existsSync(finalArchivePath)).toBe(false);
      await expect(fsp.readdir(NodeBinary.TEMP_DIR)).resolves.toEqual([]);
    } finally {
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('keeps the final archive untouched until a complete verified temporary file is ready', async () => {
    const tmpRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-node-download-atomic-'),
    );
    const previousBytes = Buffer.from('previous complete archive');
    const replacementBytes = Buffer.from('replacement complete archive');
    setLinuxVersionMetadata();
    NodeBinary.TEMP_DIR = path.join(tmpRoot, 'extracts');

    const binary = makeLinuxBinary();
    const finalArchivePath = await binary.getArchivePath();
    await fsp.mkdir(NodeBinary.TEMP_DIR, { recursive: true });
    await fsp.writeFile(finalArchivePath, previousBytes);
    jest
      .spyOn(NodeBinary, 'fetchText')
      .mockResolvedValue(
        `${sha256(replacementBytes)}  ${LINUX_ARCHIVE_FILE_NAME}\n`,
      );
    let observedTemporaryPath = '';
    jest
      .spyOn(binary, 'downloadUrlToFile')
      .mockImplementation(async (_url, destinationPath) => {
        observedTemporaryPath = destinationPath;
        expect(destinationPath).not.toBe(finalArchivePath);
        await expect(fsp.readFile(finalArchivePath)).resolves.toEqual(
          previousBytes,
        );
        await fsp.writeFile(destinationPath, replacementBytes.subarray(0, 8));
        await expect(fsp.readFile(finalArchivePath)).resolves.toEqual(
          previousBytes,
        );
        await fsp.appendFile(destinationPath, replacementBytes.subarray(8));
      });

    try {
      await binary.download();

      expect(observedTemporaryPath).toMatch(/\.download$/);
      expect(existsSync(observedTemporaryPath)).toBe(false);
      await expect(fsp.readFile(finalArchivePath)).resolves.toEqual(
        replacementBytes,
      );
    } finally {
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('detects cached binary tampering and refuses to reuse the cache entry', async () => {
    const tmpRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-node-cache-integrity-'),
    );
    const originalBinary = Buffer.from('cached-node-a');
    const tamperedBinary = Buffer.from('cached-node-b');
    setLinuxVersionMetadata();
    NodeBinary.BINARIES_DIR = path.join(tmpRoot, 'binaries');
    NodeBinary.TEMP_DIR = path.join(tmpRoot, 'extracts');

    const receiptWriter = makeLinuxBinary();

    try {
      const binaryPath = await receiptWriter.getBinaryPath();
      const receiptPath =
        await receiptWriter.getIntegrityReceiptPath(binaryPath);
      const archivePath = await receiptWriter.getArchivePath();
      const archiveSource = path.join(
        tmpRoot,
        'archive-source',
        'node-v24.13.1-linux-x64',
      );
      await fsp.mkdir(path.join(archiveSource, 'bin'), { recursive: true });
      await fsp.mkdir(NodeBinary.TEMP_DIR, { recursive: true });
      await fsp.writeFile(
        path.join(archiveSource, 'bin', 'node'),
        originalBinary,
      );
      await c(
        {
          cwd: path.dirname(archiveSource),
          gzip: true,
          file: archivePath,
        },
        [path.basename(archiveSource)],
      );
      const archive = {
        path: archivePath,
        fileName: LINUX_ARCHIVE_FILE_NAME,
        sha256: sha256(await fsp.readFile(archivePath)),
        version: TEST_VERSION,
      };
      await receiptWriter.extract(archive);
      expect(existsSync(receiptPath)).toBe(true);
      expect(existsSync(archivePath)).toBe(false);
      expect(existsSync(`${archivePath}-extract`)).toBe(false);

      const binary = makeLinuxBinary();
      await expect(binary.getBinaryPath()).resolves.toBe(binaryPath);
      await expect(binary.validateCachedBinary(binaryPath)).resolves.toBe(true);

      await fsp.writeFile(binaryPath, tamperedBinary);
      await expect(binary.validateCachedBinary(binaryPath)).resolves.toBe(
        false,
      );

      const download = jest
        .spyOn(binary, 'download')
        .mockImplementation(async () => {
          expect(existsSync(binaryPath)).toBe(false);
          expect(existsSync(receiptPath)).toBe(false);
          return archive;
        });
      const extract = jest.spyOn(binary, 'extract').mockResolvedValue();

      await binary._reconcile();

      expect(download).toHaveBeenCalledTimes(1);
      expect(extract).toHaveBeenCalledWith(archive);
    } finally {
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
