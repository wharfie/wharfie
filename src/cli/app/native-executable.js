const MACH_O_ARM64 = 0x0100000c;
const MACH_O_EXECUTE = 2;
const LC_SEGMENT_64 = 0x19;
const LC_CODE_SIGNATURE = 0x1d;
const LC_MAIN = 0x80000028;
const VM_PROT_EXECUTE = 4;

const PT_LOAD = 1;
const PT_DYNAMIC = 2;
const PT_INTERP = 3;
const PF_X = 1;
const DT_FLAGS_1 = 0x6ffffffbn;
const DF_1_PIE = 0x08000000n;
const ELF_TARGETS = Object.freeze({
  arm64: { machine: 183, loader: '/lib/ld-linux-aarch64.so.1' },
  x64: { machine: 62, loader: '/lib64/ld-linux-x86-64.so.2' },
});

/**
 * Admit a signed, thin arm64 Mach-O program. The magic number alone would also
 * admit libraries and object files, and macOS kills an unsigned arm64 program
 * only when the recipient first starts it.
 * @param {Buffer} bytes - Exact program bytes.
 * @returns {boolean} - Whether macOS arm64 can load these bytes as a program.
 */
function isDarwinExecutable(bytes) {
  if (
    bytes.length < 32 ||
    bytes.readUInt32LE(0) !== 0xfeedfacf ||
    bytes.readUInt32LE(4) !== MACH_O_ARM64 ||
    // Exclude arm64e, whose ABI is reserved for the system's own programs.
    (bytes.readUInt32LE(8) & 0xffffff) !== 0 ||
    bytes.readUInt32LE(12) !== MACH_O_EXECUTE
  ) {
    return false;
  }
  const end = 32 + bytes.readUInt32LE(20);
  if (end > bytes.length) return false;
  const found = { code: false, entry: false, signature: false };
  let offset = 32;
  for (let count = bytes.readUInt32LE(16); count > 0; count -= 1) {
    if (offset + 8 > end) return false;
    const command = bytes.readUInt32LE(offset);
    const size = bytes.readUInt32LE(offset + 4);
    if (size < 8 || offset + size > end) return false;
    if (command === LC_SEGMENT_64) {
      if (size < 72) return false;
      const start = bytes.readBigUInt64LE(offset + 40);
      const length = bytes.readBigUInt64LE(offset + 48);
      if (start + length > bytes.length) return false;
      if (length && bytes.readUInt32LE(offset + 60) & VM_PROT_EXECUTE) {
        found.code = true;
      }
    } else if (command === LC_MAIN) {
      if (size < 24 || bytes.readBigUInt64LE(offset + 8) >= bytes.length) {
        return false;
      }
      found.entry = true;
    } else if (command === LC_CODE_SIGNATURE) {
      if (size < 16) return false;
      const start = bytes.readUInt32LE(offset + 8);
      const length = bytes.readUInt32LE(offset + 12);
      if (!length || start + length > bytes.length) return false;
      found.signature = true;
    }
    offset += size;
  }
  return offset === end && found.code && found.entry && found.signature;
}

/**
 * @param {Buffer} table - Dynamic section entries.
 * @returns {boolean} - Whether a program without a loader is a static PIE rather than a library.
 */
function isStaticPie(table) {
  for (let offset = 0; offset + 16 <= table.length; offset += 16) {
    if (table.readBigUInt64LE(offset) === DT_FLAGS_1) {
      return (table.readBigUInt64LE(offset + 8) & DF_1_PIE) !== 0n;
    }
  }
  return false;
}

/**
 * Admit a little-endian ELF64 program for this machine whose entry point lies
 * in an executable segment. A dynamic program must name the target's glibc
 * loader. A static program needs none.
 * @param {Buffer} bytes - Exact program bytes.
 * @param {'arm64'|'x64'} architecture - Target architecture.
 * @returns {boolean} - Whether glibc Linux can load these bytes as a program.
 */
function isLinuxExecutable(bytes, architecture) {
  const expected = ELF_TARGETS[architecture];
  if (
    bytes.length < 64 ||
    bytes.readUInt32BE(0) !== 0x7f454c46 ||
    bytes[4] !== 2 ||
    bytes[5] !== 1 ||
    bytes[6] !== 1 ||
    // System V or GNU/Linux ABI.
    ![0, 3].includes(bytes[7]) ||
    ![2, 3].includes(bytes.readUInt16LE(16)) ||
    bytes.readUInt16LE(18) !== expected.machine ||
    bytes.readUInt32LE(20) !== 1 ||
    bytes.readUInt16LE(52) !== 64 ||
    bytes.readUInt16LE(54) !== 56
  ) {
    return false;
  }
  const positionIndependent = bytes.readUInt16LE(16) === 3;
  const entry = bytes.readBigUInt64LE(24);
  let offset = Number(bytes.readBigUInt64LE(32));
  const end = offset + bytes.readUInt16LE(56) * 56;
  if (!entry || offset < 64 || end > bytes.length) return false;
  let executable = false;
  let loader = '';
  let staticPie = false;
  for (; offset < end; offset += 56) {
    const kind = bytes.readUInt32LE(offset);
    const start = bytes.readBigUInt64LE(offset + 8);
    const length = bytes.readBigUInt64LE(offset + 32);
    if (start + length > bytes.length) return false;
    const contents = bytes.subarray(Number(start), Number(start + length));
    if (kind === PT_LOAD && bytes.readUInt32LE(offset + 4) & PF_X) {
      const address = bytes.readBigUInt64LE(offset + 16);
      if (entry >= address && entry < address + length) executable = true;
    } else if (kind === PT_INTERP) {
      if (loader) return false;
      loader = contents.toString('latin1');
      if (loader !== `${expected.loader}\0`) return false;
    } else if (kind === PT_DYNAMIC) {
      staticPie = isStaticPie(contents);
    }
  }
  return executable && (!positionIndependent || !!loader || staticPie);
}

/**
 * Check a program's format from its bytes. Never probe it by running it.
 * @param {Buffer} bytes - Exact program bytes.
 * @param {{platform: string, architecture: string}} target - Validated build target.
 * @param {string} label - Manifest path of the entrypoint.
 * @returns {void}
 */
export function assertNativeExecutable(bytes, target, label) {
  const darwin = target.platform === 'darwin';
  if (
    darwin
      ? isDarwinExecutable(bytes)
      : isLinuxExecutable(
          bytes,
          /** @type {'arm64'|'x64'} */ (target.architecture),
        )
  ) {
    return;
  }
  throw new TypeError(
    `${label} must be a compiled ${
      darwin
        ? 'macOS arm64 program: a signed Mach-O executable for arm64 only, not a universal binary'
        : `Linux ${target.architecture} program: an ELF executable that is static or uses the glibc loader`
    }.`,
  );
}
