"""One-use F -> M transform. Run at the pre-move commit in a clean checkout.

manifest <F evidence dir> records the old tree; move and repair are independent
commit boundaries. repair always reads the pre-move paths from the manifest.
"""
import json
from pathlib import Path
import posixpath as p
import re
import subprocess as sp
import sys
import unicodedata

BASE = '51ca5837229de15cfe7d82640e291ddd982fbb16'
MANIFEST = Path('docs/plans/agent-reorg-map.json')
ROOTS = ['application-state', 'contracts', 'deployment', 'execution', 'host',
         'ledger', 'operator', 'packaging', 'service', 'storage']
FENCES = 'test/runtime/execution-ledger-transaction-fences.test.js'
PROBES = {FENCES: FENCES.replace('runtime/', 'ledger/'),
          'scripts/packaging/sea/breakpoints.js': 'scripts/packaging/sea/breakpoints.js',
          'test/scripts/systemd-proof-store.test.js': 'test/scripts/systemd-proof-store.test.js'}


def git(*args):
    return sp.check_output(['git', *args], text=True).splitlines()


def expand(pattern):
    match = re.search(r'\{([^{}]+)\}', pattern)
    if match:
        for item in match[1].split(','):
            yield from expand(pattern[:match.start()] + item + pattern[match.end():])
    else:
        yield pattern


def moves(files):
    paths = {f for f in files if f.startswith(('src/', 'test/'))}
    sheet = MANIFEST.with_suffix('.md').read_text()
    table = {}
    for block in re.findall(r'```text path-map\n(.*?)```', sheet, re.S):
        for line in block.splitlines():
            if not line or line.startswith('#'):
                continue
            pattern, to = line.split(' => ')
            for glob in expand(pattern):
                regex = re.compile(re.escape(glob).replace(r'\*\*', '.*').replace(r'\*', '[^/]*'))
                selected = sorted(filter(regex.fullmatch, paths))
                assert selected, glob
                for f in selected:
                    paths.remove(f)
                    if to == '(retire-doc)':
                        assert f == 'src/core/README.md'
                        table[f] = None
                    elif to == '(keep)':
                        table[f] = f
                    elif to.endswith('/'):
                        table[f] = to + (f[len(glob)-2:] if glob.endswith('**') else p.basename(f))
                    else:
                        table[f] = to
    assert not paths and len(table) == 980, paths
    renamed = [f for f, d in table.items() if d and d != f]
    assert len(renamed) == 772
    assert sum(f.startswith('src/') for f in renamed) == 407
    assert sum(f.endswith('.test.js') for f in renamed) == 358
    assert sum(bool(d and d.startswith('quarantine/aws-controller/')) for d in table.values()) == 107
    targets = [table.get(f, f) for f in files if table.get(f, f)]
    assert len(set(unicodedata.normalize('NFC', f).casefold() for f in targets)) == len(targets)
    ignored = sp.run(['git', 'check-ignore', '--no-index', '--stdin'], text=True,
                     input='\n'.join(table[f] for f in renamed)+'\n')
    assert ignored.returncode == 1
    return table


def manifest(evidence):
    index = {}
    for row in git('ls-tree', '-r', BASE):
        info, f = row.split('\t')
        mode, kind, blob = info.split()
        assert kind == 'blob'
        index[f] = (mode, blob)
    table = moves(index)
    packs = {}
    for name, prefix in [('core', ''), ('aws', 'packages/aws/')]:
        pack = json.loads((evidence / (name + '.json')).read_text())[0]
        packs.update({prefix + entry['path']: name for entry in pack['files']})
    programs = {}
    for cfg in ['tsconfig', 'tsconfig.test', 'tsconfig.app-implementation', 'tsconfig.sea-verifier']:
        for file in (evidence / (cfg + '.log')).read_text().splitlines():
            if '/node_modules/' in file:
                continue
            old = file.split('/wharfie-cutover-baseline/')[-1]
            if old in index:
                programs.setdefault(old, []).append(cfg + '.json')
    assert len(programs) > 850
    suites = set(f.split('/wharfie-cutover-baseline/')[-1] for f in json.loads((evidence/'discovery.json').read_text()))
    assert len(suites) == 451 and suites <= index.keys()
    faults = {}
    # Bind each frozen literal to the reviewed operation, including the two
    # distinct scenarios that share the same application-state receipt anchor.
    stops = json.loads(sp.check_output(['node', '--input-type=module', '-e', """
        import {execFileSync} from 'node:child_process';
        import ts from 'typescript';
        import {SEA_BREAKPOINT_INVENTORY as records} from './scripts/packaging/sea/breakpoints.js';
        const f = execFileSync('git', ['show', process.argv[1]+':scripts/verify-package-sea.js'], {encoding:'utf8'});
        const ast = ts.createSourceFile('x.js', f, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
        const stops = {};
        function walk(node) {
          if (ts.isObjectLiteralExpression(node) && node.properties.some(p=>p.name?.text==='sourceSuffix')) {
            const data = Object.fromEntries(node.properties.map(p=>[p.name.text,p.initializer.text]));
            const line = ast.getLineAndCharacterOfPosition(node.properties[0].getStart()).line+1;
            const matched = records.filter(({breakpoint:x,id}) =>
              x.sourceSuffix===data.sourceSuffix && x.anchor===data.anchor &&
              (x.occurrence??1)===Number(data.occurrence??1) &&
              (line!==265 || id.startsWith('managed-effect/')) &&
              (line!==517 || id.startsWith('successor/')));
            if (matched.length!==1) throw Error('Unmapped fault at '+line);
            stops[line] = matched[0].id;
          }
          ts.forEachChild(node,walk);
        }
        walk(ast);
        console.log(JSON.stringify(stops));
    """, BASE]))
    assert len(stops) == len(set(stops.values())) == 31
    for caller in ['scripts/verify-package-sea.js', 'scripts/verify-systemd-user-service-linux.js',
                   'test/runtime/resources/sea-build.test.js']:
        source = '\n'.join(git('show', BASE + ':' + caller))
        for match in re.finditer(r"sourceSuffix:\s*'([^']+)'", source):
            line = source[:match.start()].count('\n') + 1
            operation = (stops[str(line)] if caller == 'scripts/verify-package-sea.js' else
                         'systemd/activation-write-committed' if caller.startswith('scripts/') else
                         'sea-build-test/developer-cli-dispatch')
            faults.setdefault(match[1], []).append(operation)
    faults['src/core/runtime/services/ledger-service-command.js'] = ['systemd/failing-resident-injection']
    faults['src/core/runtime/application-state-readiness.js'] = [
        'systemd/retained-adopted-before-destination-advance',
        'systemd/destination-advanced-before-adopted-control-cas',
    ]
    faults['src/core/lib/db/tables/local-application-activation.js'].extend(
        f'linux:{scenario}:{index}:{phase}'
        for scenario, start in [('forward', 1), ('restore', 5)]
        for index, phase in enumerate(['quiescing', 'quiescent', 'selected', 'activating', 'active'], start))
    files = []
    for old, (mode, blob) in index.items():
        dest = table.get(old, old)
        disposition = ('retire-doc' if not dest else 'keep' if dest == old else
                       'quarantine' if dest.startswith('quarantine/') else 'move')
        files.append(dict(old=old, mode=mode, blob=blob, destinations=[dest] if dest else [],
                          disposition=disposition, writer='integrator', pack=packs.get(old),
                          typePrograms=programs.get(old, []), suites=[old] if old in suites else [],
                          faultIds=faults.get(old, [])))
    additions = sorted(PROBES.get(f, f) for f in set(git('ls-files')) - index.keys())
    MANIFEST.write_text(json.dumps(dict(base=BASE, files=files, additions=additions), indent=2) + '\n')
    sp.run(['node_modules/.bin/prettier', '--write', MANIFEST], check=True)


def relocate(table):
    assert not git('status', '--porcelain')
    before = {row.split('\t')[1]: row.split()[:2] for row in git('ls-files', '-s')}
    for old, dest in table.items():
        if dest == old:
            continue
        source = Path(old)
        assert source.is_file() and not source.is_symlink()
        if not dest:
            source.unlink()
        else:
            target = Path(dest)
            assert not target.exists(), target
            target.parent.mkdir(exist_ok=True, parents=True)
            source.rename(target)
    sp.run(['git', 'add', '-A', '--', 'src', 'test', 'quarantine'], check=True)
    index = {r.split('\t')[1]: r.split()[:2] for r in git('ls-files', '-s')}
    assert index == {table.get(f, f): value for f, value in before.items() if table.get(f, f)}


def relative(src, dest):
    value = p.relpath(dest, p.dirname(src))
    return value if value.startswith('.') else './' + value


def repair(old, dest, text, table):
    def ref(match):
        value = match[0]
        target = p.normpath(p.join(p.dirname(old), value))
        if value.startswith('.') and target in table and table[target]:
            if old != dest or target != table[target]:
                return relative(dest, table[target])
            return value
        roots = ("new URL('", "path.resolve(testDir, '", "path.resolve(import.meta.dirname, '")
        if (value.startswith('.') and target == '.' and old.startswith('test/')
                and text.startswith("'", match.end()) and text.endswith(roots, 0, match.start())):
            return p.relpath('.', p.dirname(dest)) + ('/' if value.endswith('/') else '')
        if value.startswith('.') and target == 'src/core/lib/code-execution':
            return relative(dest, 'src/execution/activities')
        if target == 'src/core/lib/batch/types.js':
            return relative(dest, table['src/core/lib/batch/types.d.ts'].replace('.d.ts', '.js'))
        if target in ('examples/mcp-greetings', 'test/fixtures/apps/workflow-crash'):
            return relative(dest, target) + ('/' if value.endswith('/') else '')
        if value.startswith(('src/', 'test/')) or value.startswith(('./src/', './test/')):
            prefix = './' if value.startswith('./') else ''
            full = value[len(prefix):]
            return prefix + (table.get(full) or full)
        return value

    def segments(match):
        path = '/'.join(re.findall("'([^']+)'", match[0]))
        if path in table and table[path]:
            return ', '.join(repr(part) for part in table[path].split('/'))
        return match[0]

    # Resolve old module/file references first, including JSDoc and string fixtures.
    text = re.sub(r"(?<![A-Za-z0-9_./-])(?:\.\.?/|(?:src|test)/)[\w./-]+", ref, text)
    text = re.sub(r"'src'(?:,\s*'[\w.-]+')+", segments, text)
    if old == 'src/core/resources/builds/actor-system.js':
        def generated(match):
            parts = re.findall("'([^']+)'", match[1])
            if parts == ['actor-system-cli']:
                path = 'src/cli/packaged'
            else:
                path = table[p.normpath(p.join(p.dirname(old), *parts))]
            return 'actorSystemDir, ' + repr(relative(dest, path)) + ','
        text = re.sub(r"actorSystemDir,((?:\s*'[\w.-]+',)+)", generated, text)
    if old == 'src/cli/app/compile-application-revision.js':
        text = text.replace("  'src/core/README.md',\n", '')
    if old == 'test/cli/app/compile-application-revision.test.js':
        text = re.sub(r"^.*runtimeRoot, 'src', 'core'.*\n", '', text, flags=re.M)
        text = text.replace("await Promise.all([\n      fsp.mkdir(path.join(runtimeRoot, 'src', 'cli')),\n    ]);",
                            "await fsp.mkdir(path.join(runtimeRoot, 'src', 'cli'));")
    if old == 'test/cli/app/then-export-loading.test.js':
        # SeaBuild evaluates this string from the parent of the builder directory.
        actor = 'src/core/resources/builds/actor-system.js'
        before, after = (p.dirname(p.dirname(f)) for f in (actor, table[actor]))
        for spec in ('./builds/packaged-app-entry.js', '../runtime/operator/durable-workflow-start-command.js'):
            target = table[p.normpath(p.join(before, spec))]
            assert text.count(repr(spec)) == 1
            text = text.replace(repr(spec), repr(relative(p.join(after, 'stdin.js'), target)))
    if old == 'src/core/lib/config/db.js':
        text = text.replace('`src/core/lib`', '`src/storage`')
    if old == 'test/db/lmdb-open-choke-point.test.js':
        text = re.sub(r"'(core/[\w./-]+)'", lambda m: repr(table['src/'+m[1]][4:]), text)
        text = text.replace(r'\.\.\/\.\.\/runtime\/local-store-host', r'\.\/local-store-host')
        text = text.replace('for (const file of sourceFiles(root))',
                            """const roots = root === SRC ? [SRC, join(REPO_ROOT, 'quarantine')] : [root];
  for (const file of roots.flatMap(sourceFiles))""")
    if old == 'test/runtime/resources/sea-build.test.js':
        text = text.replace(r'src\/core\/resources\/builds\/packaged-app-entry', r'src\/cli\/packaged\/packaged-app-entry')
    if old == 'llm/prompts/work':
        text = text.replace('CLI wiring lives in src/cli; runtime and packaging live in src/core.',
                            'Start at AGENTS.md and docs/agents/<domain>.md; tests mirror src/ domains.')
    if old == 'docs/guides/trusted-node-proof.md':
        text = text.replace('test/runtime/trusted-node*', 'test/service/trusted-node*')
    if old == 'docs/guides/development-validation.md':
        text = text.replace('every `src/**/*.js`\nfile', 'every `src/**/*.js` and `quarantine/**/*.js`\nfile')
        text = text.replace('coverage from `src/**/*.js`.', 'coverage from `src/**/*.js` and `quarantine/**/*.js`.')
        text = text.replace('checks shipped source, supported examples', 'checks shipped source, quarantined modules, supported examples')
    if old == 'src/README.md':
        text = """# Source layout

Start with the decision you need to change. Tests follow the same path under
`test/`. Task guides and domain boundaries live in [docs/agents](../docs/agents/).

- `contracts/` defines identities and wire formats; `host/` handles platform access.
- `storage/` owns adapters, payloads and locks. `ledger/` owns durable transitions.
- `application-state/` coordinates checkpoints, recovery and readiness.
- `execution/` runs activities and workflows. `service/` manages resident processes.
- `deployment/` owns single-node deployments and provider drivers.
- `operator/` shares policy between `cli/` and the `cli/packaged/` host.
- `packaging/bundle/` resolves resources and bundles functions. `packaging/`
  also prepares revisions and builds standalone executables.

Public app and single-node deployment entry points remain at this directory's root.
"""
    if old == 'package.json':
        data = json.loads(text)
        i = data['files'].index('src/core/**')
        data['files'][i:i+1] = ['src/'+root+'/**' for root in ROOTS]
        data['jest']['collectCoverageFrom'].append('quarantine/**/*.js')
        for name in ['test:replacement-input', 'test:replacement-process-death', 'test:native']:
            data['scripts'][name] = data['scripts'][name].replace(' test/', ' --runTestsByPath test/', 1)
        text = json.dumps(data, indent=2, ensure_ascii=False) + '\n'
    if old == 'scripts/package-verification.js':
        text = re.sub(r"  const coreFiles = .*?\n  const cliFiles = .*?\n",
                      "  const domains = "+repr(ROOTS+['cli'])+";\n", text)
        text = text.replace('...coreFiles,\n    ...cliFiles,',
                            "...domains.flatMap((domain) => listFiles(path.join(REPO_ROOT, 'src', domain), `src/${domain}`)),")
        text = text.replace("!['apps/',", "!packedPath.startsWith('src/core/') &&\n      !['quarantine/', 'apps/',")
    if old == 'test/cli/docs-command-surface.test.js':
        text = text.replace("expect(packageJson.files).toContain('src/core/**');",
                            "expect(packageJson.files).not.toContain('src/core/**');\n    for (const root of "
                            +repr(ROOTS)+") expect(packageJson.files).toContain(`src/${root}/**`);")
    if old in ('test/ci-jest.js', 'test/scripts/ci-workflow.test.js'):
        text = text.replace("['src/**/*.js']", "['src/**/*.js','quarantine/**/*.js']")
    if old == 'test/ci-jest.test.js':
        text = text.replace("      'Coverage mismatch: src/shared.js',\n      'Coverage mismatch: src/untouched.js',",
                            "      'Coverage mismatch: src/untouched.js',\n      'Coverage mismatch: src/shared.js',")
        text = text.replace('src/untouched.js', 'quarantine/unreferenced/src/untouched.js')
    if old == 'tsconfig.json':
        text = text.replace('"src/core/**/*.js",\n    "src/cli/**/*.js",', '"src/**/*.js",\n    "quarantine/**/*.js",')
    if old == 'tsconfig.app-implementation.json':
        text = text.replace('"src/app.js",', '"src/app.js", "src/single-node-deployment.js",')
    return text


def rewrite(table, preview):
    changed = []
    for old, dest in table.items():
        if not dest or old.startswith(('llm/checkpoints/', 'llm/design/', 'llm_artifacts/', 'docs/plans/', 'scratch/')):
            continue
        path = Path(old if preview else dest)
        if path.suffix not in ('.js', '.ts', '.mjs', '.cjs', '.rs', '.py', '.sh', '.md', '.json', '.yml', '.yaml') and old not in ('bin/wharfie', 'llm/prompts/work'):
            continue
        text = path.read_text()
        revised = repair(old, dest, text, table)
        if revised != text:
            if not preview:
                path.write_text(revised)
            changed.append(dest)
        for i, line in enumerate(revised.splitlines(), 1):
            if re.search(r'(?:\bsrc/core/|\bsrc/cli/app/|\btest/(?:runtime|db|cli/app)/|\bcore/(?:runtime|lib|resources)/)', line):
                print(f'{dest}:{i}: {line.strip()[:120]}')
    print('reference/config changes:', len(changed))
    if not preview:
        sp.run(['node_modules/.bin/prettier', '--write', '--log-level', 'warn',
                *[f for f in changed if f.endswith(('.js', '.json', '.mjs'))]], check=True)


if __name__ == '__main__':
    command = sys.argv[1]
    if command == 'manifest':
        manifest(Path(sys.argv[2]))
    elif command == 'preview':
        files = git('ls-tree', '-r', '--name-only', BASE)
        expanded = moves(files)
        rewrite({**{f:expanded.get(f, f) for f in files}, **PROBES}, True)
    else:
        entries = json.loads(MANIFEST.read_text())['files']
        table = {e['old']: next(iter(e['destinations']), None) for e in entries}
        table.update(PROBES)
        if command == 'move':
            relocate(table)
        elif command == 'repair':
            rewrite(table, False)
        else:
            raise SystemExit('expected manifest, preview, move or repair')
