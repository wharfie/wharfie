import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE = fileURLToPath(
  new URL('../fixtures/apps/native-program/program.c', import.meta.url),
);

/**
 * Whether this host can build the synthetic native program. Hosted CI always
 * has a C compiler, so a missing one there is a failure instead of a skip.
 * @returns {boolean} - Whether `cc` works.
 */
export function hasCompiler() {
  const found = spawnSync('cc', ['--version'], { stdio: 'ignore' });
  if (found.status === 0) return true;
  if (process.env.CI) throw new Error('CI must provide a C compiler.');
  return false;
}

/**
 * Compile the synthetic program used by the native application tests.
 * @param {string} destination - Executable to create.
 * @param {string} [variant] - Value the program reports about itself.
 * @returns {void}
 */
export function compileNativeProgram(destination, variant = 'one') {
  const result = spawnSync(
    'cc',
    ['-O1', `-DVARIANT="${variant}"`, '-o', destination, SOURCE],
    { encoding: 'utf8', timeout: 120_000 },
  );
  if (result.status !== 0) {
    throw new Error(
      `Could not compile ${path.basename(SOURCE)}: ${result.stderr}`,
    );
  }
}

/**
 * Lay out a minimal macOS program header. It is valid enough to be admitted
 * by a format check and is never executed.
 * @param {{cpu?: number, subtype?: number, fileType?: number, entry?: boolean, signed?: boolean, code?: boolean, seed?: string}} [options] - Header variations.
 * @returns {Buffer} - Mach-O image.
 */
export function createMachO(options = {}) {
  const commands = [];
  const segment = Buffer.alloc(72);
  segment.writeUInt32LE(0x19, 0);
  segment.writeUInt32LE(72, 4);
  segment.write('__TEXT', 8);
  segment.writeBigUInt64LE(512n, 48);
  segment.writeUInt32LE(options.code === false ? 1 : 5, 60);
  commands.push(segment);
  if (options.entry !== false) {
    const main = Buffer.alloc(24);
    main.writeUInt32LE(0x80000028, 0);
    main.writeUInt32LE(24, 4);
    main.writeBigUInt64LE(400n, 8);
    commands.push(main);
  }
  if (options.signed !== false) {
    const signature = Buffer.alloc(16);
    signature.writeUInt32LE(0x1d, 0);
    signature.writeUInt32LE(16, 4);
    signature.writeUInt32LE(496, 8);
    signature.writeUInt32LE(16, 12);
    commands.push(signature);
  }
  const image = Buffer.alloc(512);
  const table = Buffer.concat(commands);
  image.writeUInt32LE(0xfeedfacf, 0);
  image.writeUInt32LE(options.cpu ?? 0x0100000c, 4);
  image.writeUInt32LE(options.subtype ?? 0, 8);
  image.writeUInt32LE(options.fileType ?? 2, 12);
  image.writeUInt32LE(commands.length, 16);
  image.writeUInt32LE(table.length, 20);
  table.copy(image, 32);
  image.write(options.seed ?? '', 420);
  return image;
}

/**
 * Lay out a minimal Linux program header. See {@link createMachO}.
 * @param {{machine?: number, type?: number, abi?: number, entry?: bigint, loader?: string, pie?: boolean, code?: boolean, seed?: string}} [options] - Header variations.
 * @returns {Buffer} - ELF image.
 */
export function createElf(options = {}) {
  const image = Buffer.alloc(1024);
  const loader = options.loader ?? '/lib64/ld-linux-x86-64.so.2';
  /** @type {number[][]} */
  const segments = [[1, options.code === false ? 4 : 5, 0, 1024]];
  if (loader) {
    image.write(`${loader}\0`, 512, 'latin1');
    segments.push([3, 4, 512, loader.length + 1]);
  }
  if (options.pie) {
    image.writeBigUInt64LE(0x6ffffffbn, 600);
    image.writeBigUInt64LE(0x08000000n, 608);
    segments.push([2, 4, 600, 16]);
  }
  image.writeUInt32BE(0x7f454c46, 0);
  image.set([2, 1, 1, options.abi ?? 0], 4);
  image.writeUInt16LE(options.type ?? 3, 16);
  image.writeUInt16LE(options.machine ?? 62, 18);
  image.writeUInt32LE(1, 20);
  image.writeBigUInt64LE(options.entry ?? 700n, 24);
  image.writeBigUInt64LE(64n, 32);
  image.writeUInt16LE(64, 52);
  image.writeUInt16LE(56, 54);
  image.writeUInt16LE(segments.length, 56);
  segments.forEach(([kind, flags, start, length], index) => {
    const offset = 64 + index * 56;
    image.writeUInt32LE(kind, offset);
    image.writeUInt32LE(flags, offset + 4);
    image.writeBigUInt64LE(BigInt(start), offset + 8);
    image.writeBigUInt64LE(BigInt(start), offset + 16);
    image.writeBigUInt64LE(BigInt(length), offset + 32);
  });
  image.write(options.seed ?? '', 800);
  return image;
}

/**
 * @param {string} [seed] - Text that makes the image distinct.
 * @returns {Buffer} - Image in this host's program format.
 */
export function createHostImage(seed = '') {
  if (process.platform === 'darwin') return createMachO({ seed });
  return process.arch === 'arm64'
    ? createElf({ machine: 183, loader: '/lib/ld-linux-aarch64.so.1', seed })
    : createElf({ seed });
}
