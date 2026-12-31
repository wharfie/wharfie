/* eslint-env jest */

import { jest } from '@jest/globals';
import { existsSync } from 'node:fs';
import path from 'node:path';

import * as bundler from '../../src/packaging/bundle/esbuild.js';
import { createProject } from '../helpers/package-inputs-project.js';

test('refuse a changed resolution even when both files are declared', async () => {
  // Only redirect the actual import, after the confinement plugin has
  // checked expected.js. The importer itself is already approved and loaded.
  /** @type {import('esbuild').Plugin} */
  const redirect = {
    name: 'redirect-after-audit',
    setup(context) {
      context.onResolve({ filter: /^\.\/expected\.js$/u }, (args) =>
        args.pluginData ? null : { path: args.importer },
      );
    },
  };
  jest.unstable_mockModule('../../src/packaging/bundle/esbuild.js', () => ({
    ...bundler,
    build: (/** @type {import('esbuild').BuildOptions} */ options) =>
      bundler.build({
        ...options,
        plugins: [...(options.plugins ?? []), redirect],
      }),
  }));
  const project = createProject();
  try {
    const { prepareInputs } =
      await import('../../src/packaging/inputs/prepare.js');
    project.write('src/expected.js', 'export const value = 1;');
    project.write(
      'src/cli.ts',
      `import { value as loaded } from './expected.js';
       export const value = 2;
       export const main = () => console.log(loaded);`,
    );
    project.declaration.sources.push('src/expected.js');
    project.declaration.assets = {};
    project.save();
    await expect(prepareInputs(project.dir, 'prepared')).rejects.toThrow(
      /differs from its audited resolution/u,
    );
    expect(existsSync(path.join(project.dir, 'prepared'))).toBe(false);
  } finally {
    jest.unstable_unmockModule('../../src/packaging/bundle/esbuild.js');
    project.remove();
  }
});
