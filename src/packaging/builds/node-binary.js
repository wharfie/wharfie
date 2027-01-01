import { createHash, randomUUID } from 'node:crypto';
import https from 'node:https';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  promises as fsp,
} from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
  readdir,
  rm,
  stat,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import JSZip from 'jszip';
import { extract as _extract } from 'tar';
import paths from '../../storage/paths.js';
import BaseResource from '../bundle/resources/base-resource.js';

const INTEGRITY_RECEIPT_VERSION = 1;
const MAX_METADATA_BYTES = 16 * 1024 * 1024;
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const EXACT_NODE_VERSION_PATTERN =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/**
 * With Node 24's environment proxy, the request doesn't own the connection
 * until CONNECT and TLS both finish. Abort that pending tunnel too, using a
 * one-request agent so a late failure can never close a pooled connection.
 * @param {AbortSignal} signal - Lifetime of this download.
 * @returns {https.Agent | undefined} - Dedicated proxy agent or default routing.
 */
function downloadProxyAgent(signal) {
  const { options } = https.globalAgent;
  if (!options?.proxyEnv || https.globalAgent.constructor !== https.Agent) {
    return undefined;
  }
  const agent = new https.Agent({ ...options, keepAlive: false });
  const connect = agent.createConnection.bind(agent);
  agent.createConnection = (config, callback) => {
    const tunnel = connect(config, callback);
    if (tunnel) {
      signal.addEventListener('abort', () => tunnel.destroy(), { once: true });
    }
    return tunnel;
  };
  return agent;
}

/**
 * @typedef DownloadedArchive
 * @property {string} path - Verified local archive path.
 * @property {string} fileName - Official Node.js distribution filename.
 * @property {string} sha256 - SHA-256 from the official checksum manifest.
 * @property {string} version - Exact Node.js version including the leading `v`.
 */

/**
 * @typedef NodeBinaryIntegrityReceipt
 * @property {number} version - Receipt schema version.
 * @property {{ nodeVersion: string, platform: string, architecture: string }} target - Cached build target.
 * @property {{ fileName: string, sha256: string }} archive - Verified upstream archive identity.
 * @property {{ sha256: string, size: number }} binary - Extracted binary integrity.
 */

/**
 * @param {string} filePath - File to hash.
 * @returns {Promise<string>} - Lowercase SHA-256 digest.
 */
async function sha256File(filePath) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(filePath), hash);
  return hash.digest('hex');
}

/**
 * @param {string} temporaryPath - Complete temporary file.
 * @param {string} finalPath - Destination path.
 * @returns {Promise<void>}
 */
async function replaceFileAtomically(temporaryPath, finalPath) {
  try {
    await fsp.rename(temporaryPath, finalPath);
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error ? error.code : '';
    if (!['EEXIST', 'EPERM'].includes(String(code))) {
      throw error;
    }

    // Windows does not replace an existing destination with rename(). The
    // downloaded bytes are already complete and verified at this point, so the
    // fallback can safely remove the old file before placing the new one.
    await rm(finalPath, { force: true });
    await fsp.rename(temporaryPath, finalPath);
  }
}

/**
 * @param {string} finalPath - Destination path.
 * @returns {string} - Unique temporary path in the destination directory.
 */
function createAtomicTemporaryPath(finalPath) {
  return join(
    dirname(finalPath),
    `.${basename(finalPath)}.${process.pid}.${randomUUID()}.download`,
  );
}

/**
 * @typedef {import('node:process')['platform']} TargetPlatform
 * @typedef {import('node:process')['arch']} TargetArch
 */
/**
 * @typedef NodeBinaryProperties
 * @property {string | function(): string} version - version.
 * @property {TargetPlatform | function(): TargetPlatform} platform - platform.
 * @property {TargetArch | function(): TargetArch} architecture - architecture.
 */

/**
 * @typedef NodeBinaryOptions
 * @property {string} name - name.
 * @property {string} [parent] - parent.
 * @property {import('../bundle/resources/reconcilable.js').default.Status} [status] - status.
 * @property {import('../bundle/resources/reconcilable.js').default[]} [dependsOn] - dependsOn.
 * @property {NodeBinaryProperties & import('../bundle/resources/typedefs.js').SharedProperties} properties - properties.
 * @property {(progress: {version: string, downloadedBytes: number, totalBytes: number|null}) => unknown} [onDownloadProgress] - Optional throttled archive download observer.
 */

class NodeBinary extends BaseResource {
  /**
   * @param {NodeBinaryOptions} options - options.
   */
  constructor({
    name,
    parent,
    status,
    dependsOn,
    properties,
    onDownloadProgress,
  }) {
    const propertiesWithDefaults = Object.assign(
      {
        version: '23',
      },
      properties,
    );
    super({
      name,
      parent,
      status,
      dependsOn,
      properties: propertiesWithDefaults,
    });
    this.onDownloadProgress =
      typeof onDownloadProgress === 'function' ? onDownloadProgress : undefined;
  }

  /**
   * Get the exact version of Node.js to download.
   * @returns {Promise<string>} - Exact version of Node.js to download.
   */
  async getExactVersion() {
    if (this.has('exactVersion')) return this.get('exactVersion');
    const requestedVersion = String(this.get('version')).replace(/^v/, '');
    if (EXACT_NODE_VERSION_PATTERN.test(requestedVersion)) {
      const exactVersion = `v${requestedVersion}`;
      this.set('exactVersion', exactVersion);
      return exactVersion;
    }

    const versions = await NodeBinary.getVersions();
    const matchingVersions = versions.filter((v) =>
      v.version.startsWith(`v${requestedVersion}`),
    );
    if (matchingVersions.length === 0) {
      throw new Error(`No Node.js version found for ${this.get('version')}`);
    }

    const latestVersion = matchingVersions[0].version;
    this.set('exactVersion', latestVersion);
    return latestVersion;
  }

  /**
   * Get the list of all Node.js versions from nodejs.org.
   * @returns {Promise<Array<NodeVersionDescription>>} - List of all Node.js versions.
   */
  static async getVersions() {
    if (NodeBinary.versions) return NodeBinary.versions;
    const url = 'https://nodejs.org/dist/index.json';
    const body = await NodeBinary.fetchText(url);
    let versions;
    try {
      versions = JSON.parse(body);
    } catch {
      // Rejected below. The parser's own message would quote the response.
    }
    if (
      !Array.isArray(versions) ||
      versions.length === 0 ||
      !versions.every(
        (entry) =>
          typeof entry?.version === 'string' &&
          Array.isArray(entry.files) &&
          entry.files.every(
            (/** @type {unknown} */ file) => typeof file === 'string',
          ),
      )
    ) {
      throw new Error(`Invalid Node.js release index: ${url}`);
    }
    NodeBinary.versions = versions;
    return versions;
  }

  /**
   * Get the name of the Node.js binary.
   * @returns {Promise<string>} - name of the Node.js binary
   */
  async getBinaryName() {
    const ext = this.get('platform') === 'win32' ? '.exe' : '';
    return `node-${await this.getExactVersion()}-${this.get(
      'platform',
    )}-${this.get('architecture')}${ext}`;
  }

  /**
   * Get the path of the Node.js binary.
   * @returns {Promise<string>} - path of the Node.js binary
   */
  async getBinaryPath() {
    if (this.has('binaryPath')) return this.get('binaryPath');
    if (!existsSync(NodeBinary.BINARIES_DIR)) {
      await mkdir(NodeBinary.BINARIES_DIR, { recursive: true });
    }
    this._setUNSAFE(
      'binaryPath',
      join(NodeBinary.BINARIES_DIR, await this.getBinaryName()),
    );
    return this.get('binaryPath');
  }

  /**
   * Get the name of the Node.js archive.
   * @returns {Promise<string>} - path of the Node.js archive
   */
  async getArchivePath() {
    if (this._archivePath) return this._archivePath;
    const ext = this.get('platform') === 'win32' ? '.zip' : '.tar.gz';
    const archiveName = `node-${await this.getExactVersion()}-${this.get(
      'platform',
    )}-${this.get('architecture')}${ext}`;
    this._archivePath = join(NodeBinary.TEMP_DIR, archiveName);
    return this._archivePath;
  }

  /**
   * @typedef targetSpec
   * @property {string} token - token.
   * @property {string} normPlatform - normPlatform.
   * @property {string} normArch - normArch.
   * @property {string} ext - ext.
   * @property {string} packagingKey - packagingKey.
   * @property {boolean} isWin - isWin.
   * @property {boolean} isMac - isMac.
   */
  /**
   * Map Node/OS tokens and choose packaging for our extractor.
   * - We extract .zip on Windows.
   * - We extract .tar.gz on macOS (Node publishes osx-*-tar).
   * - For everything else we keep your existing .tar.gz assumption.
   * @param {string} platform - platform.
   * @param {string} arch - arch.
   * @returns {targetSpec} - Result.
   */
  static resolveTargetSpec(platform, arch) {
    // Normalize platform
    const isWin = platform === 'win32';
    const isMac = platform === 'darwin';
    const token = isWin ? 'win' : isMac ? 'osx' : platform;
    // Normalize arch (Node uses x64/arm64; windows 32-bit is x86)
    const normArch = arch === 'ia32' ? 'x86' : arch;
    const normPlatform = isWin ? 'win' : platform;

    // What packaging do we intend to download?
    // (Keep your extractor expectations: zip on win; tar.gz elsewhere)
    const ext = isWin ? '.zip' : '.tar.gz';
    const packagingKey = isWin ? 'zip' : 'tar';

    return { token, normPlatform, normArch, ext, packagingKey, isWin, isMac };
  }

  /**
   * Build candidate "files" keys to validate against index.json.
   * Node's `files` array sometimes lists either a base key (linux-x64)
   * and sometimes keyed by packaging (osx-arm64-tar, win-x64-zip).
   * @param {string} token - token.
   * @param {string} normArch - normArch.
   * @param {string} packagingKey - packagingKey.
   * @returns {string[]} - Result.
   */
  static candidateFilesKeys(token, normArch, packagingKey) {
    const base = `${token}-${normArch}`;
    // Try most-specific first, then fallback to base:
    return [
      `${base}-${packagingKey}`, // e.g. osx-arm64-tar, win-x64-zip
      base, // e.g. linux-x64
    ];
  }

  /**
   * Construct the official archive filename without consulting the release
   * catalog. Cache receipts already prove that this exact target was
   * downloaded and validated when the entry was created.
   * @returns {Promise<string>} - Official Node.js distribution filename.
   */
  async getOfficialArchiveFileName() {
    const version = await this.getExactVersion();
    const { normPlatform, normArch, ext } = NodeBinary.resolveTargetSpec(
      this.get('platform'),
      this.get('architecture'),
    );
    return `node-${version}-${normPlatform}-${normArch}${ext}`;
  }

  /**
   * Get the URL of the Node.js binary to download.
   * Validates against index.json "files" to ensure artifact exists,
   * and maps darwin->osx properly.
   * @returns {Promise<string>} URL of the Node.js binary to download.
   */
  async getUrl() {
    const version = await this.getExactVersion();
    const versions = await NodeBinary.getVersions();
    const meta = versions.find((v) => v.version === version);
    if (!meta) {
      throw new Error(`No metadata found for Node.js ${version}`);
    }

    const { token, normArch, packagingKey } = NodeBinary.resolveTargetSpec(
      this.get('platform'),
      this.get('architecture'),
    );

    // Validate that at least one acceptable "files" key exists
    const keys = NodeBinary.candidateFilesKeys(token, normArch, packagingKey);
    const available = new Set(meta.files);
    const ok = keys.some((k) => available.has(k));
    if (!ok) {
      throw new Error(
        `Node.js ${version} does not publish binaries for ${token}-${normArch}. Available: ${meta.files.join(
          ', ',
        )}`,
      );
    }
    // node-v23.11.1-darwin-x64.tar.gz

    // Construct URL with our normalized token + arch + chosen ext
    // Examples:
    //  - mac:  https://nodejs.org/dist/v23.11.1/node-v23.11.1-osx-arm64.tar.gz
    //  - win:  https://nodejs.org/dist/v24.11.0/node-v24.11.0-win-x64.zip
    //  - linux (kept as .tar.gz per your extractor): node-vX-linux-x64.tar.gz
    const fileName = await this.getOfficialArchiveFileName();
    return `https://nodejs.org/dist/${version}/${fileName}`;
  }

  /**
   * @returns {Promise<string>} - Official checksum manifest URL.
   */
  async getChecksumsUrl() {
    return `https://nodejs.org/dist/${await this.getExactVersion()}/SHASUMS256.txt`;
  }

  /**
   * Run one GET request. The idle limit also covers connecting and waiting for
   * headers. A failure closes the connection and names the URL.
   * @template T
   * @param {string} url - HTTPS URL.
   * @param {number} timeoutMs - Limit for the whole request, body included.
   * @param {(response: import('node:http').IncomingMessage) => Promise<T>} read - Reads the whole body.
   * @returns {Promise<T>} - Result of `read`.
   */
  static async request(url, timeoutMs, read) {
    const controller = new AbortController();
    const { signal } = controller;
    const idleMs = NodeBinary.IDLE_TIMEOUT_MS;
    const idle = () => controller.abort(new Error(`no data for ${idleMs}ms`));
    const headers = setTimeout(idle, idleMs);
    const deadline = setTimeout(
      () => controller.abort(new Error(`timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    try {
      /** @type {import('node:http').IncomingMessage} */
      const response = await new Promise((resolve, reject) => {
        // While a proxy tunnel is opening, an aborted request emits no error.
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
        const agent = downloadProxyAgent(signal);
        https
          .get(url, { signal, timeout: idleMs, agent }, resolve)
          .on('timeout', idle)
          .on('error', reject);
      });
      clearTimeout(headers);
      if (response.statusCode !== 200) {
        throw new Error(`HTTP ${response.statusCode}`);
      }
      const result = await read(response);
      // An abort discards unread data, so a late one can end the body early.
      signal.throwIfAborted();
      return result;
    } catch (error) {
      // Close an unfinished response instead of draining it. The first reason
      // wins, so a timeout isn't reported as the disconnect it causes.
      // A proxy rejection can include its credentials and arbitrary status text.
      const proxyFailure =
        error &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'ERR_PROXY_TUNNEL';
      controller.abort(proxyFailure ? new Error('proxy tunnel failed') : error);
      const code = signal.reason?.code;
      const message = String(signal.reason?.message ?? 'request failed');
      const detail =
        !code || message.includes(code) ? message : `${message} ${code}`.trim();
      throw new Error(`Download failed (${detail}): ${url}`, {
        cause: signal.reason,
      });
    } finally {
      clearTimeout(headers);
      clearTimeout(deadline);
    }
  }

  /**
   * @param {string} url - HTTPS URL.
   * @returns {Promise<string>} - UTF-8 response body.
   */
  static async fetchText(url) {
    return await NodeBinary.request(
      url,
      NodeBinary.TEXT_TIMEOUT_MS,
      async (response) => {
        const chunks = [];
        let size = 0;
        for await (const chunk of response) {
          size += chunk.length;
          if (size > MAX_METADATA_BYTES)
            throw new Error('metadata exceeds 16 MiB');
          chunks.push(chunk);
        }
        return Buffer.concat(chunks).toString('utf8');
      },
    );
  }

  /**
   * @param {string} url - HTTPS URL.
   * @param {string} destinationPath - Temporary destination path.
   * @returns {Promise<void>}
   */
  async downloadUrlToFile(url, destinationPath) {
    await NodeBinary.request(url, NodeBinary.ARCHIVE_TIMEOUT_MS, (response) =>
      this.writeArchive(response, destinationPath),
    );
  }

  /**
   * @param {import('node:http').IncomingMessage} response - Archive response.
   * @param {string} destinationPath - Temporary destination path.
   * @returns {Promise<void>}
   */
  async writeArchive(response, destinationPath) {
    const contentType = String(
      response.headers['content-type'] || '',
    ).toLowerCase();
    if (!/zip|tar|gzip|octet-stream/.test(contentType)) {
      throw new Error(`unexpected content-type '${contentType}'`);
    }

    const reportProgress = this.onDownloadProgress;
    if (!reportProgress) {
      await pipeline(
        response,
        createWriteStream(destinationPath, { flags: 'wx', mode: 0o600 }),
      );
      return;
    }

    const contentLengthHeader = response.headers['content-length'];
    const parsedContentLength = Number(
      Array.isArray(contentLengthHeader)
        ? contentLengthHeader[0]
        : contentLengthHeader,
    );
    const totalBytes =
      Number.isSafeInteger(parsedContentLength) && parsedContentLength >= 0
        ? parsedContentLength
        : null;
    const version = await this.getExactVersion();
    let downloadedBytes = 0;
    let lastReportedBytes = 0;
    const reportInterval = totalBytes
      ? Math.max(1024 * 1024, Math.ceil(totalBytes / 10))
      : 5 * 1024 * 1024;
    reportProgress({ version, downloadedBytes, totalBytes });
    const progressStream = new Transform({
      transform(chunk, _encoding, callback) {
        downloadedBytes += chunk.length;
        const complete = totalBytes !== null && downloadedBytes >= totalBytes;
        try {
          if (
            complete ||
            downloadedBytes - lastReportedBytes >= reportInterval
          ) {
            lastReportedBytes = downloadedBytes;
            reportProgress({ version, downloadedBytes, totalBytes });
          }
          callback(null, chunk);
        } catch (error) {
          callback(/** @type {Error} */ (error));
        }
      },
    });

    await pipeline(
      response,
      progressStream,
      createWriteStream(destinationPath, { flags: 'wx', mode: 0o600 }),
    );
    if (downloadedBytes !== lastReportedBytes) {
      reportProgress({ version, downloadedBytes, totalBytes });
    }
  }

  /**
   * @param {string} manifest - Official SHASUMS256.txt contents.
   * @param {string} fileName - Exact target distribution filename.
   * @returns {string} - Lowercase expected SHA-256.
   */
  static findChecksum(manifest, fileName) {
    for (const line of String(manifest).split(/\r?\n/)) {
      const match = /^([0-9a-f]{64})\s+\*?(.+?)\s*$/i.exec(line);
      if (match && match[2] === fileName) {
        return match[1].toLowerCase();
      }
    }

    throw new Error(
      `Official Node.js checksum manifest does not include ${fileName}`,
    );
  }

  /**
   * @param {string} fileName - Exact target distribution filename.
   * @returns {Promise<string>} - Official lowercase SHA-256.
   */
  async getExpectedArchiveChecksum(fileName) {
    const checksumsUrl = await this.getChecksumsUrl();
    const manifest = await NodeBinary.fetchText(checksumsUrl);
    return NodeBinary.findChecksum(manifest, fileName);
  }

  /**
   * Download the Node.js archive and verify status + content-type.
   * @returns {Promise<DownloadedArchive>} - Verified archive metadata.
   */
  async download() {
    await mkdir(NodeBinary.TEMP_DIR, { recursive: true });
    const url = await this.getUrl();
    const archivePath = await this.getArchivePath();
    const officialFileName = basename(new URL(url).pathname);
    const expectedSha256 =
      await this.getExpectedArchiveChecksum(officialFileName);
    const temporaryPath = createAtomicTemporaryPath(archivePath);

    try {
      await this.downloadUrlToFile(url, temporaryPath);
      const actualSha256 = await sha256File(temporaryPath);
      if (actualSha256 !== expectedSha256) {
        throw new Error(
          `Node.js archive checksum mismatch for ${officialFileName}: expected ${expectedSha256}, received ${actualSha256}`,
        );
      }

      await replaceFileAtomically(temporaryPath, archivePath);
      return {
        path: archivePath,
        fileName: officialFileName,
        sha256: expectedSha256,
        version: await this.getExactVersion(),
      };
    } catch (error) {
      await rm(temporaryPath, { force: true });
      throw error;
    }
  }

  /**
   * @param {string} [binaryPath] - Cached binary path.
   * @returns {Promise<string>} - Integrity receipt path.
   */
  async getIntegrityReceiptPath(binaryPath) {
    return `${binaryPath || (await this.getBinaryPath())}.integrity.json`;
  }

  /**
   * @param {DownloadedArchive} downloadedArchive - Verified archive metadata.
   * @param {string} binaryPath - Extracted binary path.
   * @returns {Promise<NodeBinaryIntegrityReceipt>} - Written receipt.
   */
  async writeIntegrityReceipt(downloadedArchive, binaryPath) {
    const exactVersion = await this.getExactVersion();
    const officialFileName = basename(new URL(await this.getUrl()).pathname);
    const archiveSha256 = String(downloadedArchive.sha256 || '').toLowerCase();

    if (
      downloadedArchive.version !== exactVersion ||
      downloadedArchive.fileName !== officialFileName ||
      !SHA256_PATTERN.test(archiveSha256)
    ) {
      throw new Error(
        'Cannot write integrity receipt for an unverified archive',
      );
    }

    const binaryStat = await stat(binaryPath);
    const receipt = /** @type {NodeBinaryIntegrityReceipt} */ ({
      version: INTEGRITY_RECEIPT_VERSION,
      target: {
        nodeVersion: exactVersion,
        platform: String(this.get('platform')),
        architecture: String(this.get('architecture')),
      },
      archive: {
        fileName: officialFileName,
        sha256: archiveSha256,
      },
      binary: {
        sha256: await sha256File(binaryPath),
        size: binaryStat.size,
      },
    });

    const receiptPath = await this.getIntegrityReceiptPath(binaryPath);
    const temporaryReceiptPath = createAtomicTemporaryPath(receiptPath);
    try {
      await writeFile(
        temporaryReceiptPath,
        `${JSON.stringify(receipt, null, 2)}\n`,
        { encoding: 'utf8', flag: 'wx', mode: 0o600 },
      );
      await replaceFileAtomically(temporaryReceiptPath, receiptPath);
    } catch (error) {
      await rm(temporaryReceiptPath, { force: true });
      throw error;
    }

    return receipt;
  }

  /**
   * Validate both receipt identity and current cached binary bytes.
   * @param {string} [binaryPath] - Cached binary path.
   * @returns {Promise<boolean>} - Whether the cache entry is safe to reuse.
   */
  async validateCachedBinary(binaryPath) {
    const resolvedBinaryPath = binaryPath || (await this.getBinaryPath());
    if (!existsSync(resolvedBinaryPath)) return false;

    try {
      const receiptPath =
        await this.getIntegrityReceiptPath(resolvedBinaryPath);
      const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
      const exactVersion = await this.getExactVersion();
      const officialFileName = await this.getOfficialArchiveFileName();
      const binaryStat = await stat(resolvedBinaryPath);

      if (
        receipt?.version !== INTEGRITY_RECEIPT_VERSION ||
        receipt?.target?.nodeVersion !== exactVersion ||
        receipt?.target?.platform !== String(this.get('platform')) ||
        receipt?.target?.architecture !== String(this.get('architecture')) ||
        receipt?.archive?.fileName !== officialFileName ||
        !SHA256_PATTERN.test(String(receipt?.archive?.sha256 || '')) ||
        !SHA256_PATTERN.test(String(receipt?.binary?.sha256 || '')) ||
        receipt?.binary?.size !== binaryStat.size ||
        !binaryStat.isFile()
      ) {
        return false;
      }

      return (await sha256File(resolvedBinaryPath)) === receipt.binary.sha256;
    } catch {
      return false;
    }
  }

  /**
   * @param {string} [binaryPath] - Cached binary path.
   * @returns {Promise<void>}
   */
  async removeCachedBinary(binaryPath) {
    const resolvedBinaryPath = binaryPath || (await this.getBinaryPath());
    await Promise.all([
      rm(resolvedBinaryPath, { force: true }),
      rm(await this.getIntegrityReceiptPath(resolvedBinaryPath), {
        force: true,
      }),
    ]);
  }

  /**
   * Re-hash the placed archive immediately before extraction, closing the
   * download-to-extraction tampering window.
   * @param {DownloadedArchive | undefined} downloadedArchive - Download metadata.
   * @returns {Promise<DownloadedArchive>} - Revalidated archive metadata.
   */
  async verifyArchiveBeforeExtraction(downloadedArchive) {
    const archivePath =
      downloadedArchive?.path || (await this.getArchivePath());
    const exactVersion = await this.getExactVersion();
    const officialFileName = basename(new URL(await this.getUrl()).pathname);
    const expectedSha256 = downloadedArchive
      ? String(downloadedArchive.sha256 || '').toLowerCase()
      : await this.getExpectedArchiveChecksum(officialFileName);

    if (
      (downloadedArchive && downloadedArchive.version !== exactVersion) ||
      (downloadedArchive && downloadedArchive.fileName !== officialFileName) ||
      !SHA256_PATTERN.test(expectedSha256)
    ) {
      throw new Error('Cannot extract an unverified Node.js archive');
    }

    const actualSha256 = await sha256File(archivePath);
    if (actualSha256 !== expectedSha256) {
      await rm(archivePath, { force: true });
      throw new Error(
        `Node.js archive checksum mismatch for ${officialFileName}: expected ${expectedSha256}, received ${actualSha256}`,
      );
    }

    return {
      path: archivePath,
      fileName: officialFileName,
      sha256: expectedSha256,
      version: exactVersion,
    };
  }

  /**
   * @param {DownloadedArchive} [downloadedArchive] - Verified download metadata.
   * @returns {Promise<void>}
   */
  async extract(downloadedArchive) {
    const verifiedArchive =
      await this.verifyArchiveBeforeExtraction(downloadedArchive);
    const binaryPath = await this.getBinaryPath();
    let extractionPath;
    let published = false;

    try {
      // The download directory and persistent cache can be on different devices.
      // Extract privately on the destination filesystem before publishing by rename.
      extractionPath = await mkdtemp(
        join(dirname(binaryPath), '.node-extract-'),
      );
      const extractedBinary =
        this.get('platform') === 'win32'
          ? await this.extractWindowsZip(verifiedArchive.path, extractionPath)
          : await this.extractUnixTar(verifiedArchive.path, extractionPath);

      await replaceFileAtomically(extractedBinary, binaryPath);
      published = true;
      await this.writeIntegrityReceipt(verifiedArchive, binaryPath);
    } catch (error) {
      if (published) await this.removeCachedBinary(binaryPath);
      throw error;
    } finally {
      await Promise.all([
        rm(verifiedArchive.path, { force: true }),
        ...(extractionPath
          ? [rm(extractionPath, { force: true, recursive: true })]
          : []),
      ]);
    }
  }

  /**
   * Extract a .zip for Windows, returning path to the 'node.exe'.
   * Uses JSZip for in-memory extraction.
   * @param {string} archivePath - archivePath.
   * @param {string} [extractDir] - Private destination-filesystem staging directory.
   * @returns {Promise<string>} - Path to the extracted 'node.exe' binary.
   */
  async extractWindowsZip(archivePath, extractDir = `${archivePath}-extract`) {
    const zipData = await readFile(archivePath);
    const jszip = new JSZip();
    const zip = await jszip.loadAsync(zipData);

    // Typically: node-v22.0.0-win-x64/node.exe
    let nodeExePath = '';
    await mkdir(extractDir, { recursive: true });

    // Iterate through zip files
    const fileNames = Object.keys(zip.files);
    // We want something like: "node.exe" in "node-v22.0.0-win-x64/"
    for (const fname of fileNames) {
      if (/\/node\.exe$/.test(fname)) {
        nodeExePath = fname;
        break;
      }
    }
    if (!nodeExePath) {
      throw new Error('Could not find node.exe in the downloaded zip');
    }

    // Extract just node.exe
    const fileData = await zip.files[nodeExePath].async('nodebuffer');

    // We'll place it in extractDir/node.exe
    const finalPath = join(extractDir, 'node.exe');
    await writeFile(finalPath, fileData);

    return finalPath;
  }

  /**
   * Extract a .tar.xz and return the path to the extracted 'node' binary.
   * @param {string} archivePath - archivePath.
   * @param {string} [extractDir] - Private destination-filesystem staging directory.
   * @returns {Promise<string>} - Path to the extracted 'node' binary.
   */
  async extractUnixTar(archivePath, extractDir = `${archivePath}-extract`) {
    // Extract to a new folder
    await mkdir(extractDir, { recursive: true });

    await _extract({
      file: archivePath,
      cwd: extractDir,
      strict: true,
    });

    const subDirs = await readdir(extractDir);
    if (subDirs.length !== 1) {
      throw new Error(
        `Expected exactly 1 top-level dir in tar, got: ${subDirs.length}`,
      );
    }

    const nodeBinary = join(extractDir, subDirs[0], 'bin', 'node');
    if (!existsSync(nodeBinary)) {
      throw new Error(`Node binary not found at: ${nodeBinary}`);
    }

    return nodeBinary;
  }

  async _reconcile() {
    const binaryPath = await this.getBinaryPath();
    if (existsSync(binaryPath)) {
      if (await this.validateCachedBinary(binaryPath)) return;
      await this.removeCachedBinary(binaryPath);
    } else {
      await rm(await this.getIntegrityReceiptPath(binaryPath), { force: true });
    }

    const downloadedArchive = await this.download();
    await this.extract(downloadedArchive);
  }

  async _destroy() {
    if (!this.has('binaryPath')) return;
    await this.removeCachedBinary(this.get('binaryPath'));
  }
}

/**
 * @typedef {Object} NodeVersionDescription
 * @property {string} version - The version string.
 * @property {string} date - The release date.
 * @property {string[]} files - The files available for this version.
 * @property {string} npm - The npm version.
 * @property {string} v8 - The v8 version.
 * @property {string} uv - The uv version.
 * @property {string} zlib - The zlib version.
 * @property {string} openssl - The openssl version.
 * @property {string} modules - The modules version.
 * @property {string | false} lts - The LTS codename, or false if the version is not LTS.
 * @property {string} security - The security support status.
 */
/**
 * @type {NodeVersionDescription[] | undefined}
 */
NodeBinary.versions = undefined;

NodeBinary.IDLE_TIMEOUT_MS = 30_000;

NodeBinary.TEXT_TIMEOUT_MS = 2 * 60_000;

// Allows about 30 KB/s. A stalled archive hits the idle limit long before this.
NodeBinary.ARCHIVE_TIMEOUT_MS = 30 * 60_000;

NodeBinary.BINARIES_DIR = join(paths.data, 'node_binaries');

NodeBinary.TEMP_DIR = join(paths.temp, 'extracts');

export default NodeBinary;
