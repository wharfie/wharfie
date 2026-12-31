import { readFile } from 'node:fs/promises';
import { expect } from '@jest/globals';

/** @param {string} file */
export function readDoc(file) {
  return readFile(new URL(`../../../${file}`, import.meta.url), 'utf8');
}

/** @param {string} file */
export async function readLeaf(file) {
  const hubs = file.startsWith('cli/')
    ? ['cli-reference']
    : ['rust-applications', 'rust-operations'];
  const pages = await Promise.all(
    hubs.map((hub) => readDoc(`docs/guides/${hub}.md`)),
  );
  for (const page of pages) {
    expect(page).toContain(`](${file}`);
  }
  return readDoc(`docs/guides/${file}`);
}
