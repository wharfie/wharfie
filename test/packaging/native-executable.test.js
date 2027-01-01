import { describe, expect, it } from '@jest/globals';

import { assertNativeExecutable } from '../../src/packaging/revision/native-executable.js';
import { createElf, createMachO } from '../helpers/native-program.js';

const MAC = { platform: 'darwin', architecture: 'arm64' };
const LINUX_X64 = { platform: 'linux', architecture: 'x64' };
const LINUX_ARM64 = { platform: 'linux', architecture: 'arm64' };
const ARM_LOADER = '/lib/ld-linux-aarch64.so.1';

describe('native program formats', () => {
  it.each([
    ['signed macOS program', createMachO(), MAC],
    ['glibc x64 program', createElf(), LINUX_X64],
    ['fixed-address glibc program', createElf({ type: 2 }), LINUX_X64],
    [
      'glibc arm64 program',
      createElf({ machine: 183, loader: ARM_LOADER }),
      LINUX_ARM64,
    ],
    ['static program', createElf({ type: 2, loader: '' }), LINUX_X64],
    ['static PIE', createElf({ loader: '', pie: true }), LINUX_X64],
  ])('admits a %s', (_name, bytes, target) => {
    expect(() => assertNativeExecutable(bytes, target, 'entry')).not.toThrow();
  });

  it.each([
    ['an x64 program', createMachO({ cpu: 0x01000007 })],
    ['an arm64e program', createMachO({ subtype: 0x80000002 })],
    ['a dynamic library', createMachO({ fileType: 6 })],
    ['a program without an entry point', createMachO({ entry: false })],
    ['a program without code', createMachO({ code: false })],
    ['an unsigned program', createMachO({ signed: false })],
    ['a universal binary', Buffer.from('cafebabe00000002'.padEnd(200, '0'))],
    ['a truncated program', createMachO().subarray(0, 300)],
    ['a Linux program', createElf()],
    ['a script', Buffer.from('#!/bin/sh\nexit 0\n')],
    ['an empty file', Buffer.alloc(0)],
  ])('refuses %s on macOS', (_name, bytes) => {
    expect(() => assertNativeExecutable(bytes, MAC, 'entry')).toThrow(
      'entry must be a compiled macOS arm64 program',
    );
  });

  it.each([
    ['another architecture', createElf({ machine: 183, loader: ARM_LOADER })],
    ['a musl loader', createElf({ loader: '/lib/ld-musl-x86_64.so.1' })],
    ['a loader outside the system', createElf({ loader: '/opt/ld.so' })],
    ['a shared library', createElf({ loader: '' })],
    ['an object file', createElf({ type: 1 })],
    ['another operating system', createElf({ abi: 9 })],
    ['an entry point outside its code', createElf({ entry: 4096n })],
    ['no entry point', createElf({ entry: 0n })],
    ['no code', createElf({ code: false })],
    ['truncated contents', createElf().subarray(0, 900)],
    ['a macOS program', createMachO()],
    ['a script', Buffer.from('#!/bin/sh\nexit 0\n')],
  ])('refuses %s on Linux x64', (_name, bytes) => {
    expect(() => assertNativeExecutable(bytes, LINUX_X64, 'entry')).toThrow(
      'entry must be a compiled Linux x64 program',
    );
  });
});
