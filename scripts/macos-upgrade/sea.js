import {
  APPLICATION_REVISION_ASSET_NAME,
  ARTIFACT_RUNTIME_ASSET_NAME,
  validateEmbeddedRevisionRuntimePair,
} from '../../src/core/resources/builds/lib/revision-runtime-assets.js';
import { VOLUME_SUPERVISION_BANNER } from '../../src/core/resources/builds/lib/sea-supervision.js';
import { readAt } from './files.js';
import { check } from './issues.js';

const UNSUPPORTED = 'artifact-unsupported';
const LC_SEGMENT_64 = 0x19;
const SEGMENT = 'NODE_SEA'.padEnd(16, '\0');
const SECTION = '__NODE_SEA_BLOB\0';
/** @type {Record<number, string>} */
const ARCHITECTURES = { 0x100000c: 'arm64', 0x1000007: 'x64' };

/**
 * Find the one Node SEA section through the Mach-O load commands. Searching
 * the bytes instead could select a lookalike from a bundled asset.
 * @param {number} fd - Held executable.
 * @param {number} size - File size.
 * @returns {{architecture: string, start: number, end: number}} - Exact section bounds.
 */
function findBlob(fd, size) {
  check(Number.isSafeInteger(size) && size >= 32, UNSUPPORTED);
  const header = readAt(fd, 0, 32);
  const architecture = ARCHITECTURES[header.readUInt32LE(4)];
  check(
    header.readUInt32LE(0) === 0xfeedfacf &&
      architecture &&
      header.readUInt32LE(12) === 2,
    UNSUPPORTED,
  );
  const commandsLength = header.readUInt32LE(20);
  check(commandsLength <= size - 32, UNSUPPORTED);
  const commands = readAt(fd, 32, commandsLength);
  let cursor = 0;
  let blob;
  for (let index = header.readUInt32LE(16); index > 0; index--) {
    check(cursor + 8 <= commands.length, UNSUPPORTED);
    const length = commands.readUInt32LE(cursor + 4);
    check(length >= 8 && cursor + length <= commands.length, UNSUPPORTED);
    const command = commands.subarray(cursor, cursor + length);
    cursor += length;
    if (command.readUInt32LE(0) !== LC_SEGMENT_64) continue;
    check(length >= 72, UNSUPPORTED);
    // Apple's getsectdata compares segment names as NUL-terminated C strings.
    // Never skip a NODE_SEA segment that carries non-zero trailing padding.
    const rawSegment = command.toString('latin1', 8, 24);
    if (rawSegment.split('\0', 1)[0] !== 'NODE_SEA') continue;
    check(rawSegment === SEGMENT, UNSUPPORTED);
    // One 72-byte segment command, then one 80-byte regular section.
    check(
      !blob &&
        length === 152 &&
        command.readUInt32LE(64) === 1 &&
        command.toString('latin1', 72, 88) === SECTION &&
        command.toString('latin1', 88, 104) === SEGMENT &&
        (command.readUInt32LE(136) & 0xff) === 0,
      UNSUPPORTED,
    );
    const vmaddr = command.readBigUInt64LE(24);
    const vmsize = command.readBigUInt64LE(32);
    const fileoff = command.readBigUInt64LE(40);
    const filesize = command.readBigUInt64LE(48);
    const sectionAddr = command.readBigUInt64LE(104);
    const sectionSize = command.readBigUInt64LE(112);
    const start = command.readUInt32LE(120);
    check(
      sectionAddr === vmaddr &&
        fileoff === BigInt(start) &&
        start >= 32 + commands.length &&
        start <= size &&
        sectionSize >= 9n &&
        sectionSize <= BigInt(size - start) &&
        filesize >= sectionSize &&
        vmsize >= filesize &&
        fileoff + filesize <= BigInt(size),
      UNSUPPORTED,
    );
    blob = { architecture, start, end: start + Number(sectionSize) };
  }
  check(blob && cursor === commands.length, UNSUPPORTED);
  return blob;
}

/**
 * Read the revision sealed into a packaged executable without running it.
 * Accept only the Node 24 layout written by Wharfie's packager: assets, no
 * snapshot, code cache or exec arguments. Any other layout is unverified.
 * @param {number} fd - Held executable.
 * @param {number} size - File size.
 * @returns {import('../../src/core/resources/builds/lib/revision-runtime-assets.js').EmbeddedRevisionRuntimePair & {architecture: string, volumeBoundSupervision: boolean}} - Recomputed embedded identity and declared worker protocol.
 */
export function readEmbeddedIdentity(fd, size) {
  const { architecture, start, end } = findBlob(fd, size);
  // Magic, flags (no warning, has assets), then exec argv extension `cli`.
  check(
    readAt(fd, start, 9).toString('hex') === '20da43010900000002',
    UNSUPPORTED,
  );
  let cursor = start + 9;
  const integer = () => {
    check(cursor + 8 <= end, UNSUPPORTED);
    const raw = readAt(fd, cursor, 8).readBigUInt64LE();
    check(raw <= BigInt(Number.MAX_SAFE_INTEGER), UNSUPPORTED);
    cursor += 8;
    return Number(raw);
  };
  const skip = () => {
    const length = integer();
    check(length <= end - cursor, UNSUPPORTED);
    cursor += length;
    return length;
  };
  const text = () => {
    const length = skip();
    return new TextDecoder('utf-8', { fatal: true }).decode(
      readAt(fd, cursor - length, length),
    );
  };
  skip(); // Main path.
  // Only the first line of the main code counts. An asset, inline source
  // map or application string can also contain the protocol name.
  const codeLength = skip();
  const banner = Buffer.from(`${VOLUME_SUPERVISION_BANNER}\n`);
  const volumeBoundSupervision =
    codeLength > banner.length &&
    readAt(fd, cursor - codeLength, banner.length).equals(banner);
  /** @type {Map<string, string | null>} */
  const assets = new Map();
  for (let count = integer(); count > 0; count--) {
    const name = text();
    check(!assets.has(name), UNSUPPORTED);
    if (
      name === APPLICATION_REVISION_ASSET_NAME ||
      name === ARTIFACT_RUNTIME_ASSET_NAME
    )
      assets.set(name, text());
    else {
      skip();
      assets.set(name, null);
    }
  }
  check(cursor === end, UNSUPPORTED);
  return {
    architecture,
    volumeBoundSupervision,
    ...validateEmbeddedRevisionRuntimePair(
      JSON.parse(assets.get(APPLICATION_REVISION_ASSET_NAME) ?? ''),
      JSON.parse(assets.get(ARTIFACT_RUNTIME_ASSET_NAME) ?? ''),
    ),
  };
}
