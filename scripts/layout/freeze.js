import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/**
 * Read the actual modes and objects, not the diff's rename guesses.
 * @param {string[]} args - Git plumbing command.
 * @returns {Map<string, {mode: string, blob: string}>} - Repository paths.
 */
function inventory(args) {
  const raw = execFileSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 8 << 20,
  });
  const result = new Map();
  for (const row of raw.split('\0')) {
    if (!row) continue;
    const tab = row.indexOf('\t');
    const [mode, second, third] = row.slice(0, tab).split(' ');
    const path = row.slice(tab + 1);
    assert(!result.has(path), `unmerged path: ${path}`);
    assert(second === 'blob' || third === '0', `unexpected Git entry: ${row}`);
    result.set(path, { mode, blob: second === 'blob' ? third : second });
  }
  return result;
}

/**
 * Historical proof only. Ordinary lint must work without F or a full clone.
 * @param {string} base - Frozen revision.
 * @param {string} mapPath - Reviewed manifest for this cutover.
 */
export function verifyFreeze(base, mapPath) {
  assert.match(base, /^[0-9a-f]{40}$/);
  const map = JSON.parse(readFileSync(mapPath, 'utf8'));
  assert.equal(map.base, base, 'wrong frozen revision');
  const before = inventory(['ls-tree', '-rz', base]);
  const after = inventory(['ls-files', '--stage', '-z']);
  const claimed = new Map();
  const retired = [];
  /** @type {(file: string, owner: string, mode?: string) => void} */
  const claim = (file, owner, mode) => {
    const key = file.normalize('NFC').toLowerCase();
    assert(
      !claimed.has(key),
      `${file}: already claimed by ${claimed.get(key)}`,
    );
    claimed.set(key, owner);
    const target = after.get(file);
    assert(target, `${owner}: missing destination ${file}`);
    assert(
      ['100644', '100755'].includes(target.mode),
      `${file}: not a regular file`,
    );
    if (mode)
      assert.equal(target.mode, mode, `${owner}: mode changed at ${file}`);
    after.delete(file);
  };
  for (const entry of map.files) {
    const { old, blob, mode, destinations, disposition } = entry;
    assert.deepEqual(
      before.get(old),
      { blob, mode },
      `${old}: wrong or repeated input`,
    );
    before.delete(old);
    if (disposition === 'retire-doc') {
      assert.deepEqual(destinations, []);
      retired.push(old);
      continue;
    }
    assert(destinations.length, `${old}: dropped input`);
    for (const file of destinations) {
      claim(file, old, mode);
      if (old.startsWith('src/') && old.endsWith('.js')) {
        assert(
          file.endsWith('.js'),
          `${old}: missing implementation at ${file}`,
        );
        assert.equal(
          file.startsWith('quarantine/'),
          disposition === 'quarantine',
          old,
        );
      }
      if (old.endsWith('.test.js'))
        assert(file.endsWith('.test.js'), `${old}: lost suite`);
      if (old !== file && !destinations.includes(old)) {
        assert(!after.has(old), `${old}: original still tracked`);
      }
    }
  }
  assert.deepEqual(retired, ['src/core/README.md']);
  assert.deepEqual([...before.keys()], [], 'unmapped inputs');
  for (const file of map.additions) claim(file, 'addition');
  assert.deepEqual([...after.keys()], [], 'unrecorded outputs');
}
