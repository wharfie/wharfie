import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { verifyFreeze } from '../../scripts/layout/freeze.js';
describe('checkout references', () => {
  it('requires every input to opt into a real many-to-one merge in the index', () => {
    const cwd = mkdtempSync(path.join(process.cwd(), 'tmp-layout-'));
    /** @param {...string} args */
    const git = (...args) =>
      execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    try {
      git('init', '-q');
      const retired = 'src/core/README.md';
      const first = 'src/cli/first.js';
      const second = 'src/cli/second.js';
      for (const file of [retired, first, second]) {
        mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
        writeFileSync(path.join(cwd, file), `// ${file}\n`);
      }
      git('add', 'src');
      const base = git('write-tree');
      const files = [retired, first, second].map((old) => ({
        old,
        blob: git('rev-parse', `${base}:${old}`),
        mode: '100644',
        destinations: old === retired ? [] : [first],
        disposition: old === retired ? 'retire-doc' : 'merge',
      }));
      const manifest = path.join(cwd, 'map.json');
      const verify = () => {
        writeFileSync(manifest, JSON.stringify({ base, files, additions: [] }));
        verifyFreeze(base, manifest, cwd);
      };
      git('rm', '-q', '--cached', retired, second);
      verify();
      files[1].disposition = 'keep';
      expect(verify).toThrow('already claimed');
      files[1].disposition = 'merge';
      git('add', second);
      expect(verify).toThrow('original still tracked');
      files[2].destinations = [second];
      files[2].disposition = 'keep';
      expect(verify).toThrow('merge with only one input');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

});
