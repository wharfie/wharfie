import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { jest } from '@jest/globals';
import { checkLayout } from '../../scripts/check-layout.js';
import { checkDependencies } from '../../scripts/layout/dependencies.js';
import { links, references, selectors } from '../../scripts/layout/paths.js';

/** @param {Record<string,string>} tree */
function graph(tree) {
  /** @type {string[]} */
  const failures = [];
  checkDependencies(
    new Map(Object.entries(tree)),
    (file, line, rule, target) => {
      failures.push(`${file}:${line} ${rule} ${target}`);
    },
  );
  return failures;
}

const alias = `
  function getWharfiePublicAppEntrypoint() {
    const url = import.meta.url;
    return fileURLToPath(new URL('../../app.js', url));
  }
  const options = { alias: {
    ['@wharfie/wharfie/app']: getWharfiePublicAppEntrypoint(),
    ['wharfie:developer-cli']: developerCliEntrypoint,
  } };
`;

describe('direct product edges', () => {
  it('keeps the portable oracle and the product independent', () => {
    expect(
      graph({
        'conformance/v1/case.js': "import '../../src/contracts/id.js';",
        'src/contracts/id.js': "import '../../conformance/v1/case.js';",
      }),
    ).toEqual([
      expect.stringContaining('case.js:1 dependency'),
      expect.stringContaining('id.js:1 dependency'),
    ]);
  });

  it('confines oracle code and integrity tests to conformance and tooling', () => {
    const verifier = 'test/scripts/portable-contract.test.js';
    const tree = {
      [verifier]: `import 'node:crypto'; import 'ajv/dist/2020.js';
        import '../../conformance/v1/case.js';`,
      'conformance/v1/case.js': "export * from './helper.js';",
      'conformance/v1/helper.js': '',
      'test/helpers/shim.js': "export * from '../../engines/blood/codec.js';",
      'engines/blood/codec.js': '',
    };
    expect(graph(tree)).toEqual([]);
    for (const file of [verifier, 'conformance/v1/case.js']) {
      for (const code of [
        "import '../../test/helpers/shim.js';",
        "export * from '../../engines/blood/codec.js';",
        "import('@wharfie/wharfie/app');",
        "require('@wharfie/aws');",
        "new URL('../../engines/', import.meta.url);",
        'import(implementation);',
      ])
        expect(graph({ ...tree, [file]: code })).toEqual([
          expect.stringMatching(/dependency|unclassified-load/),
        ]);
    }
  });

  it('flags direct SDK, engine and helper imports in portable sources', () => {
    for (const [file, text] of [
      ['probe.py', 'from sdk.python import codec'],
      ['probe.py', 'if __name__ == "__main__": from sdk.rust import codec'],
      ['probe.py', 'from sdk.python \\\n  import codec'],
      ['probe.py', 'import json, engines.blood as oracle'],
      ['probe.py', 'try: import json, \\\n  engines . blood as oracle'],
      ['probe.py', 'importlib.import_module("wharfie")'],
      ['probe.py', 'from scripts.helper import encode'],
      [
        'probe.go',
        'import (\n "os"\n w "github.com/wharfie/wharfie/sdk/go"\n)',
      ],
      [
        'probe.go',
        'import (\n "os" // exit (process)\n w "github.com/wharfie/wharfie/sdk/go"\n)',
      ],
      [
        'go.mod',
        'require (\n example.org/x v1.0.0 // (indirect)\n github.com/wharfie/wharfie/sdk/go v0.0.0\n)',
      ],
      ['go.mod', 'replace codec => ../../engines/rust'],
      ['probe.rs', 'use wharfie_app::codec;'],
      ['probe.rs', 'fn check() { wharfie_resident::replay(); }'],
      ['probe.rs', 'include!("../../test/helpers/codec.rs");'],
      ['probe.rs', '#[path = r"../../sdk/rust/src/json.rs"] mod json;'],
      ['probe.rs', '#[path = r#"../../sdk/rust/src/finite.rs"#] mod finite;'],
      ['probe.rs', 'include!(r##"../../sdk/rust/src/json.rs"##);'],
      ['probe.rs', 'include_bytes!(r"../../sdk/rust/src/json.rs");'],
      ['probe.rs', 'include! { "../../sdk/rust/src/json.rs" }'],
      ['probe.rs', 'include_str!["../../sdk/rust/src/json.rs"];'],
      ['Cargo.toml', 'codec = { path = "../../sdk/rust" }'],
      ['Cargo.toml', 'resident = { package = "wharfie-resident" }'],
      ['probe.blood', 'import engines.blood.codec'],
      ['package.blood', 'c_sources: ["../../engines/blood/shim.c"]'],
      ['probe.c', '#include "../../scripts/codec.h"'],
      ['probe.h', '#include <wharfie/resident.h>'],
    ])
      expect(graph({ [`conformance/v1/${file}`]: text })).toEqual([
        expect.stringContaining('dependency'),
      ]);
    for (const statement of [
      'from util.shim import probe',
      'if ready: from util . shim import probe',
      'from util import shim',
      'from util import (\n  other,\n  shim as local,\n)',
      'from util import (  # shared (test) helpers\n  shim,\n)',
    ])
      expect(
        graph({
          'conformance/v1/check.py': statement,
          'util/shim.py': 'from engines import probe',
        }),
      ).toEqual([expect.stringContaining('dependency')]);
  });

  it('checks conditional Rust module paths without choosing a target', () => {
    expect(
      graph({
        'conformance/v1/probe.rs': `#[cfg_attr(target_os = "linux",
          path = "../../sdk/rust/src/json.rs")]
          #[cfg_attr(unix, cfg_attr(test, path = r#"../../sdk/rust/src/finite.rs"#))]
          #[cfg_attr(windows, path = "local.rs")]
          mod codec;`,
        'conformance/v1/local.rs': '',
      }),
    ).toEqual([
      'conformance/v1/probe.rs:2 dependency ../../sdk/rust/src/json.rs',
      'conformance/v1/probe.rs:3 dependency ../../sdk/rust/src/finite.rs',
    ]);
  });

  it('keeps Rust comments and string data out of attribute syntax', () => {
    expect(
      graph({
        'conformance/v1/probe.rs': `#[cfg_attr(unix, doc = "See [codec]",
          path = /* local on other targets */ "../../sdk/rust/src/json.rs")]
          #[cfg_attr(test, // [json]
          path = r#"../../sdk/rust/src/finite.rs"#)]
          #[cfg_attr(windows, /* nested /* ] */ path = "wrong.rs" */ path = "local.rs")]
          #[doc = r##"Example: #[path = "wrong.rs"] mod other;"##]
          mod codec;
          // include!("wrong.rs");
          include!(/* [doc] */ "local.rs");`,
        'conformance/v1/local.rs': '',
      }),
    ).toEqual([
      'conformance/v1/probe.rs:2 dependency ../../sdk/rust/src/json.rs',
      'conformance/v1/probe.rs:4 dependency ../../sdk/rust/src/finite.rs',
    ]);
  });

  it('keeps paths visible after escaped Rust characters', () => {
    for (const escape of ['\\x7f', '\\u{1f}'])
      expect(
        graph({
          'conformance/v1/probe.rs': `fn q(c: char) -> bool { matches!(c, '${escape}'|'"') }
            #[path = "../../sdk/rust/src/json.rs"] mod json;`,
        }),
      ).toEqual([
        'conformance/v1/probe.rs:2 dependency ../../sdk/rust/src/json.rs',
      ]);
  });

  it('balances bracketed includes inside conditional Rust attributes', () => {
    expect(
      graph({
        'conformance/v1/probe.rs': `#[cfg_attr(unix, doc = include_str!["local.rs"],
          path = "../../sdk/rust/src/json.rs")]
        #[cfg_attr(windows, path = "local.rs")]
        mod codec;`,
        'conformance/v1/local.rs': '',
      }),
    ).toEqual([
      'conformance/v1/probe.rs:2 dependency ../../sdk/rust/src/json.rs',
    ]);
  });

  it('allows standard libraries and independent guest and witness modules', () => {
    expect(
      graph({
        'conformance/v1/guest/client.py': 'import json, hashlib',
        'conformance/v1/guest/example.py':
          '"""Example: import sdk"""\n# import engines\nif ready: import json',
        'conformance/v1/guest/test_guest.py':
          'from unittest.mock import Mock\nfrom client import encode',
        'conformance/v1/driver/witness.go':
          'import (\n "os/exec" /* "sdk" */\n "encoding/json"\n)',
        'conformance/v1/check.rs': 'use std::io; use serde_json::Value;',
        'conformance/v1/reader.rs': '#[path = r#"check.rs"#] mod check;',
        'conformance/v1/probe.blood': 'import std.ffi',
        'conformance/v1/probe.c': '#include <stdio.h>\n#include "local.h"',
        'conformance/v1/local.h': '',
      }),
    ).toEqual([]);
  });

  it('keeps the two nested domains separate and the execution exception file-specific', () => {
    const tree = {
      'src/app.js': "import './execution/app-runs.js';",
      'src/execution/app-runs.js':
        "import '../packaging/bundle/function-resource.js';",
      'src/packaging/bundle/function-resource.js': alias,
      'src/packaging/application/build.js':
        "import '../bundle/function-resource.js';",
      'src/cli/packaged/index.js': "import 'commander';",
      'src/cli/entry.js': "import '../packaging/application/build.js';",
    };
    expect(graph(tree)).toEqual([]);
    expect(
      graph({
        ...tree,
        'src/execution/other.js': tree['src/execution/app-runs.js'],
        'src/packaging/bundle/a.js': "export * from '../application/build.js';",
        'src/cli/packaged/b.js':
          "import '../../packaging/application/build.js';",
        'src/cli/c.js': "import './packaged/index.js';",
        'src/operator/o.js': "import '../cli/entry.js';",
      }),
    ).toEqual([
      expect.stringContaining('other.js:1 dependency'),
      expect.stringContaining('a.js:1 dependency export'),
      expect.stringContaining('b.js:1 dependency'),
      expect.stringContaining('c.js:1 dependency'),
      expect.stringContaining('o.js:1 dependency'),
    ]);
  });

  it('resolves declarations for types without mistaking them for JS implementations', () => {
    const tree = {
      'src/app.d.ts': "export type { Progress } from './execution/types.js';",
      'src/execution/types.d.ts': 'export type Progress = number;',
    };
    expect(graph(tree)).toEqual([]);
    expect(
      graph({
        ...tree,
        'src/contracts/data.js':
          "/** @type {import('../execution/types.js').Progress} */ let a;",
        'src/host/other.d.ts':
          "export type Leak = import('../execution/types.js').Progress;",
        'src/execution/a.mjs': "import './types.js';",
        'src/execution/b.cjs': "require.resolve('./Types.js');",
      }),
    ).toEqual([
      expect.stringContaining('data.js:1 dependency type'),
      expect.stringContaining('other.d.ts:1 dependency type'),
      expect.stringContaining('a.mjs:1 untracked-or-wrong-case'),
      expect.stringContaining('b.cjs:1 untracked-or-wrong-case'),
    ]);
  });

  it('resolves computed loads and rejects unknown alternatives, shadowed constants and untracked outputs', () => {
    const errors = graph({
      'src/contracts/a.js': `
        const base = '../../quarantine';
        const file = 'old.js';
        const local = './ok.js';
        function load(local) { return import(local); }
        const other = path.join(import.meta.dirname, base, 'aws-controller','src', file);
        const later = () => import(pathToFileURL(other).href);
        const req = createRequire(import.meta.url);
        req.resolve('../' + 'host/b.js');
        import(flag ? local : input);
        import('./build/generated.js');
        import('commander');
        import('@wharfie/wharfie/app');
      `,
      'src/contracts/ok.js': '',
      'src/host/b.js': '',
      'src/app.js': '',
      'quarantine/aws-controller/src/old.js': '',
    });
    expect(errors).toEqual([
      expect.stringContaining(':5 unclassified-load'),
      expect.stringContaining(':7 dependency lazy-import → quarantine/'),
      expect.stringContaining(':9 dependency resolve → src/host/b.js'),
      expect.stringContaining(':10 unclassified-load'),
      expect.stringContaining(':11 untracked-or-wrong-case'),
      expect.stringContaining(':12 commander'),
      expect.stringContaining(':13 dependency eager-import → src/app.js'),
    ]);
  });

  it('follows require aliases and does not confer transitive storage access on deployment', () => {
    const tree = {
      'src/storage/db.js': '',
      'src/ledger/store.js': "export { open } from '../storage/db.js';",
      'src/deployment/command.js': "import { open } from '../ledger/store.js';",
    };
    expect(graph(tree)).toEqual([]);
    expect(
      graph({
        ...tree,
        'src/deployment/command.js': `
        import { createRequire as make } from 'node:module';
        const req = make(import.meta.url);
        const locate = req.resolve;
        locate('../storage/db.js');
        req(moduleName);
        const dynamic = () => import(\`../\${'storage'}/db.js\`);
        /** @import { DB } from '../storage/db.js' */
        const example = "/** @type {import('./fixture.js').DB} */";
      `,
      }),
    ).toEqual([
      expect.stringContaining(':5 dependency resolve → src/storage/db.js'),
      expect.stringContaining(':6 unclassified-load'),
      expect.stringContaining(':7 dependency lazy-import → src/storage/db.js'),
      expect.stringContaining(':8 dependency type → src/storage/db.js'),
    ]);
  });

  it('resolves require and resolve aliases from the factory origin', () => {
    const tree = {
      'src/host/core-runtime-dependencies.js': '',
      'src/packaging/builds/core-runtime-dependencies.js': '',
    };
    const file = 'src/host/probe.js';
    const other = `path.resolve(import.meta.dirname, '../packaging/builds/actor-system.js')`;
    const spec = "'./core-runtime-dependencies.js'";
    expect(
      graph({
        ...tree,
        [file]: `
        const req = createRequire(${other});
        const locate = req.resolve;
        locate(${spec});
        createRequire(${other})(${spec});
        createRequire(input).resolve(${spec});
      `,
      }),
    ).toEqual([
      expect.stringContaining('dependency resolve → src/packaging/builds/'),
      expect.stringContaining('dependency require → src/packaging/builds/'),
      expect.stringContaining('unclassified-base'),
    ]);
    expect(
      graph({
        ...tree,
        'src/host/lmdb-module.js': `createRequire(import.meta.url).resolve(${spec});`,
      }),
    ).toEqual([]);
  });

  it('applies contract I/O rules to builtin loads without banning HTTP URL construction', () => {
    expect(
      graph({
        'src/contracts/probe.js': `
        process.getBuiltinModule('fs');
        process.getBuiltinModule('node:sqlite');
        process.getBuiltinModule(name);
        process.getBuiltinModule('node:crypto');
      `,
        'src/host/request.js': `
        process.getBuiltinModule('node:fs');
        new URL(path.slice(1) + suffix, baseUrl + '/');
        new URL(name, import.meta.url);
      `,
      }),
    ).toEqual([
      expect.stringContaining('contract-io fs'),
      expect.stringContaining('contract-io node:sqlite'),
      expect.stringContaining('unclassified-load'),
      expect.stringContaining('unclassified-url'),
    ]);
  });

  it('permits only source app lazy preparation and actual output aliases', () => {
    const tree = {
      'src/app.js': `const path = './packaging/revision/load-app.js'; export const load = () => import(path);`,
      'src/packaging/revision/load-app.js': '',
      'src/packaging/builds/sea-build.js': alias,
      'src/packaging/bundle/function-resource.js': alias,
    };
    expect(graph(tree)).toEqual([]);
    expect(
      graph({
        ...tree,
        'src/packaging/builds/sea-build.js': alias.replace(
          'developerCliEntrypoint',
          'other',
        ),
      }),
    ).toEqual([expect.stringContaining('program-input developer-alias')]);
    expect(
      graph({
        ...tree,
        'src/app.js': `await import('./packaging/revision/load-app.js');`,
        'src/packaging/builds/sea-build.js': `${alias}\nimport '../../app.js';`,
        'src/packaging/bundle/function-resource.js': alias
          .replace('alias:', 'other:')
          .replace("['@wharfie/wharfie/app']", 'unrelated'),
      }),
    ).toEqual([
      expect.stringContaining('app.js:1 dependency'),
      expect.stringContaining('dependency import → src/app.js'),
      expect.stringContaining('program-input app-alias'),
    ]);
  });

  it('distinguishes an eager subcycle inside lazy and type cycles', () => {
    const errors = graph({
      'src/ledger/a.js': "export * from './b.js';",
      'src/ledger/b.js':
        "import('./a.js'); const load = () => import('./c.js');",
      'src/ledger/c.js':
        "import './b.js'; /** @typedef {import('./d.js').D} D */",
      'src/ledger/d.js': "import './a.js';",
    });
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('eager-cycle eager-import → src/ledger/a.js'),
        expect.stringContaining('lazy-cycle lazy-import → src/ledger/c.js'),
        expect.stringContaining('type-cycle type → src/ledger/d.js'),
      ]),
    );
  });

  it('does not grandfather a runtime cycle between existing type peers', () => {
    const scope = 'src/packaging/bundle/resources/resource-scope.js';
    const runtime = 'src/packaging/bundle/resources/runtime-config.js';
    expect(
      graph({
        [scope]: "/** @typedef {import('./runtime-config.js').C} C */",
        [runtime]: "/** @typedef {import('./resource-scope.js').S} S */",
      }),
    ).toEqual([]);
    expect(
      graph({
        [scope]: "(() => require('./runtime-config.js'))();",
        [runtime]: "import './resource-scope.js';",
      }),
    ).toEqual([
      expect.stringContaining('eager-cycle'),
      expect.stringContaining('eager-cycle'),
    ]);
  });

  it('requires the local boundary proof and rejects an extra load even in a loader', () => {
    const file = 'src/host/module-namespace.js';
    const code =
      'async function importModuleNamespace(url) { return import(moduleNamespaceUrl(url.href)); }';
    const proof = {
      'test/packaging/then-export-loading.test.js':
        "it('checks file URLs', () => importModuleNamespace(url));",
    };
    expect(graph({ [file]: code, ...proof })).toEqual([]);
    expect(graph({ [file]: code })).toEqual([
      expect.stringContaining('boundary-test'),
    ]);
    for (const fake of [
      "it('other', () => {}); // importModuleNamespace(url)",
      "test('other', () => 'importModuleNamespace(url)');",
      "it.skip('disabled', () => importModuleNamespace(url));",
      "describe.skip('group', () => it('disabled', () => importModuleNamespace(url)));",
    ]) {
      expect(
        graph({
          [file]: code,
          'test/packaging/then-export-loading.test.js': fake,
        }),
      ).toEqual([expect.stringContaining('boundary-test')]);
    }
    expect(graph({ [file]: `${code}\nimport(input);`, ...proof })).toEqual([
      expect.stringContaining('unclassified-load'),
    ]);
    expect(
      graph({
        [file]: code.replace(
          'function importModuleNamespace',
          'function unrelated',
        ),
        ...proof,
      }),
    ).toEqual([expect.stringContaining('unclassified-load')]);
  });

  it('rejects native LMDB opens that bypass the routed storage factory', () => {
    const reviewed = {
      'src/host/core-runtime-dependencies.js': '',
      'src/host/lmdb-module.js': `import { requirePackagedCoreRuntimeDependency } from './core-runtime-dependencies.js';
         export function getLmdbModule() { return sourceRequire('lmdb'); }`,
      'src/storage/adapters/lmdb.js':
        "import { getLmdbModule } from '../../host/lmdb-module.js';",
      'src/storage/db.js': "const load = () => import('./adapters/lmdb.js');",
    };
    expect(graph(reviewed)).toEqual([]);
    expect(
      graph({
        ...reviewed,
        'src/storage/db.js': `${reviewed['src/storage/db.js']} void load();`,
      }),
    ).toEqual([expect.stringContaining('lmdb-boundary')]);
    for (const code of [
      "import { open as start } from 'lmdb'; start(path);",
      "const name = 'lmdb'; require(name).open(path);",
      "import { getLmdbModule } from '../host/lmdb-module.js'; getLmdbModule().open(path);",
      "async function open() { return (await import('./adapters/lmdb.js')).default(); }",
      "import { requirePackagedCoreRuntimeDependency as get } from '../host/core-runtime-dependencies.js'; get('lmdb').open(path);",
      "import * as runtime from '../host/core-runtime-dependencies.js'; runtime.requirePackagedCoreRuntimeDependency('lmdb').open(path);",
      "export * from '../host/core-runtime-dependencies.js';",
    ]) {
      expect(graph({ ...reviewed, 'src/storage/other.js': code })).toEqual([
        expect.stringContaining('lmdb-boundary'),
      ]);
    }
    expect(
      graph({
        'quarantine/old.js': "import { open } from 'lmdb'; open(path);",
      }),
    ).toEqual([expect.stringContaining('lmdb-boundary')]);
  });

  it('restricts the optional companion to the tested lazy fixed-package loader', () => {
    const file = 'src/host/aws-provider-module.js';
    const proof = {
      'test/host/aws-provider-seal.test.js':
        "test('bindings', () => boundary.loadAwsProviderBindings());",
    };
    const code = `const name = '@wharfie/aws'; function load() { const specifier = name; return import(specifier); }`;
    expect(graph({ ...proof, [file]: code })).toEqual([]);
    expect(
      graph({
        ...proof,
        [file]: `${code} function init() { load(); } init();`,
      }),
    ).toEqual([expect.stringContaining('provider-boundary')]);
    expect(
      graph({
        ...proof,
        [file]: code.replace('import(specifier)', "import('@wharfie/aws')"),
      }),
    ).toEqual([expect.stringContaining('provider-boundary')]);
    expect(
      graph({ 'src/deployment/aws.js': "import '@wharfie/aws';" }),
    ).toEqual([expect.stringContaining('provider-boundary')]);
    expect(
      graph({ [file]: code.replace('specifier = name', 'specifier = input') }),
    ).toEqual([expect.stringContaining('unclassified-load')]);
  });

  it('follows both generated CLI choices independently of the direct operator import', () => {
    const actor = 'src/packaging/builds/actor-system.js';
    const targets = [
      'src/cli/packaged/packaged-app-entry.js',
      'src/cli/packaged/ledger-service-command.js',
      'src/host/packaged-app-storage.js',
      'src/host/local-app-storage-context.js',
      'src/host/core-runtime-dependencies.js',
    ];
    const tree = {
      ...Object.fromEntries(targets.map((name) => [name, ''])),
      'src/cli/packaged/index.js': '',
      'src/cli/packaged/with-mcp.js': '',
    };
    const code = `
      import cli from '../../cli/packaged/index.js';
      function version(target) { return \`node\${target.nodeVersion}\`; }
      const dir = typeof import.meta.dirname === 'string' ? import.meta.dirname : fallback;
      const operator = path.resolve(dir,'..','..','cli','packaged', mcp ? 'with-mcp.js' : 'index.js');
      function entryCode() {
        const loader = enabled
          ? \`const loadDeveloperCliModule = () => import(\${JSON.stringify(moduleNamespaceUrl(PACKAGED_CLI_SPECIFIER))});\`
          : 'const loadDeveloperCliModule = null;';
        return \`import op from \${JSON.stringify(operator)};
          \${loader}
          ${targets.map((name, i) => `import mod${i} from \${JSON.stringify(path.resolve(dir,'../../../${name}'))};`).join('\n')}\`;
      }`;
    expect(graph({ ...tree, [actor]: code })).toEqual([]);
    expect(graph({ ...tree, [actor]: code.replace('${loader}', '') })).toEqual([
      expect.stringContaining('program-input developer-loader'),
    ]);
    for (const extra of [
      "await import('../../quarantine/old.js');",
      'void loadDeveloperCliModule();',
      "require('../../test/helper.js');",
      '${unclassified}',
    ]) {
      expect(
        graph({
          ...tree,
          [actor]: code.replace('${loader}', '${loader} ' + extra),
        }),
      ).toEqual(
        expect.arrayContaining([expect.stringContaining('program-input')]),
      );
    }
    expect(
      graph({ ...tree, [actor]: code.replace('import mod1', '// removed') }),
    ).toEqual([
      expect.stringContaining(
        'program-input src/cli/packaged/ledger-service-command.js',
      ),
    ]);
    expect(
      graph({ ...tree, [actor]: code.replace('with-mcp.js', 'dev.js') }),
    ).toEqual([
      expect.stringContaining('program-input src/cli/packaged/dev.js'),
      expect.stringContaining('program-input src/cli/packaged/with-mcp.js'),
    ]);
  });
});

describe('checkout references', () => {
  it('checks workflow paths for staged engines and fixture inputs', () => {
    const files = new Map([
      ['package.json', '{}'],
      [
        '.github/workflows/example.yml',
        `run: blood build engines/blood/main.blood
         run: go run conformance/v1/probe.go conformance/v1/ok.raw
         run: verify conformance/v1/missing.schema.json`,
      ],
      ['conformance/v1/ok.raw', ''],
    ]);
    /** @type {import('../../scripts/layout/dependencies.js').Report} */
    const collect = () => {};
    const report = jest.fn(collect);
    selectors(files, report);
    expect(report.mock.calls.filter((c) => c[2] === 'command-path')).toEqual([
      [
        '.github/workflows/example.yml',
        1,
        'command-path',
        'engines/blood/main.blood',
      ],
      [
        '.github/workflows/example.yml',
        2,
        'command-path',
        'conformance/v1/probe.go',
      ],
      [
        '.github/workflows/example.yml',
        3,
        'command-path',
        'conformance/v1/missing.schema.json',
      ],
    ]);
  });

  it('checks literal JSON inputs in portable callers', () => {
    const report = jest.fn();
    const missing = 'conformance/v1/missing.json';
    const files = new Map([
      ['conformance/v1/ok.json', '{}'],
      ['scripts/cases.py', `load("${missing}")`],
      [
        'scripts/cases.js',
        `load("conformance/v1/ok.json"); load("${missing}")`,
      ],
    ]);
    references(files, report);
    expect(report.mock.calls).toEqual([
      ['scripts/cases.py', 1, 'caller-path', missing],
      ['scripts/cases.js', 1, 'caller-path', missing],
    ]);
  });

  it('checks duplicate slugs, fragments, case, explicit anchors and fenced examples', () => {
    const pages = new Map([
      [
        'docs/overview.md',
        '[Next](guides/cli.md#run-it-1) [Old](guides/cli.md#old)',
      ],
      [
        'docs/guides/cli.md',
        '# Run it!\n```sh\n# Run it!\n[example](not-a-page)\n```\n## Run `it`\n<a id="old"></a>',
      ],
    ]);
    const report = jest.fn();
    links(pages, report);
    expect(report).not.toHaveBeenCalled();
    pages.set(
      'docs/overview.md',
      '[Case](guides/CLI.md)\n[Missing](guides/cli.md#run-it-2)',
    );
    links(pages, report);
    expect(report.mock.calls).toEqual([
      ['docs/overview.md', 1, 'broken-link', 'guides/CLI.md'],
      ['docs/overview.md', 2, 'broken-fragment', 'guides/cli.md#run-it-2'],
    ]);
  });

  it('catches split path callers without blanketing guides or negative tests', () => {
    const report = jest.fn();
    references(
      new Map([
        ['llm/checkpoints/2026-01-01-example.md', 'src/core/runtime/old.js'],
        ['docs/plans/example.md', 'src/core/runtime/old.js'],
        [
          'docs/guides/example.md',
          '[history](https://github.com/wharfie/wharfie/blob/8ff96b76/src/core/lib/id.js)\n`src/core/lib/id.js`',
        ],
        [
          'test/fixtures/entry.js',
          `expect(list).not.toContain('src/core/old.js');\npath.join(root, 'src',\n'core','lib');`,
        ],
        ['scripts/helper.py', `root / "test" / "runtime" / "a.test.js"`],
        [
          'scripts/package-verification.js',
          `!packedPath.startsWith('src/core/') && !['quarantine/', 'apps/'].some(isPacked);\nload('src/core/runtime/a.js');\nload('src/core/');\nload('src/core/lib/duckdb-client.js');`,
        ],
        [
          'sdk/rust/src/example.rs',
          `root.join("experiments").join("rust-runtime").join("apps")`,
        ],
        ['.rwx/push.yaml', 'run: node scripts/missing.js'],
        ['scripts/install.js', `path.join(root, 'src', 'host', 'gone.js')`],
        ['docs/guides/app.md', `defineApp({ main: './src/cli/main.js' });`],
        [
          'test/fixtures/app.js',
          `const entry = { path: './src/host/job.js' };`,
        ],
      ]),
      report,
    );
    expect(report.mock.calls).toEqual([
      ['docs/plans/example.md', 1, 'stale-path', 'src/core'],
      ['docs/guides/example.md', 2, 'stale-path', 'src/core'],
      ['test/fixtures/entry.js', 2, 'stale-path', 'src/core'],
      ['scripts/helper.py', 1, 'stale-path', 'test/runtime'],
      ['scripts/package-verification.js', 2, 'stale-path', 'src/core'],
      ['scripts/package-verification.js', 3, 'stale-path', 'src/core'],
      ['scripts/package-verification.js', 4, 'stale-path', 'src/core'],
      [
        'sdk/rust/src/example.rs',
        1,
        'stale-path',
        'experiments/rust-runtime/apps',
      ],
      ['.rwx/push.yaml', 1, 'caller-path', 'scripts/missing.js'],
      ['scripts/install.js', 1, 'missing-path', 'src/host/gone.js'],
    ]);
  });

  it('rejects discovery filters even when all named suites still exist', () => {
    const files = new Map();
    for (const ignored of [false, true]) {
      const report = jest.fn();
      files.set(
        'package.json',
        JSON.stringify({
          jest: {
            testMatch: ['<rootDir>/test/**/*.test.js'],
            ...(ignored && {
              testPathIgnorePatterns: ['/test/recovery/resident-authored'],
            }),
          },
        }),
      );
      selectors(files, report);
      expect(report.mock.calls.some(([, , rule]) => rule === 'discovery')).toBe(
        ignored,
      );
    }
  });

  it('rejects a duplicate replacing one death suite, missing flags and unknown workflow commands', () => {
    const names = [
      'application-state-partial-hydration-recovery',
      'resident-coordinator-authority',
      'resident-authored',
      'reconstructed-resident',
    ].map((name) => `test/recovery/${name}-crash-subprocess.test.js`);
    const prefix =
      'TZ=UTC node ./test/run-jest.js --silent --runInBand --detectOpenHandles --runTestsByPath ';
    const script = 'test:replacement-process-death';
    /** @param {string} command */
    function check(command) {
      const files = new Map(names.map((name) => [name, '']));
      files.set(
        'package.json',
        JSON.stringify({ scripts: { [script]: command } }),
      );
      files.set(
        '.github/workflows/ci.yml',
        `run: npm run ${script}\nrun: npm run test:missing`,
      );
      /** @type {import('../../scripts/layout/dependencies.js').Report} */
      const collect = () => {};
      const report = jest.fn(collect);
      selectors(files, report);
      return report.mock.calls
        .filter(
          ([, , rule, target]) =>
            target.startsWith(script) || rule === 'npm-script',
        )
        .map(([, , , target]) => target);
    }
    expect(check(prefix + names.join(' '))).toEqual(['test:missing']);
    const bad = [names[0], names[0], ...names.slice(2)];
    expect(
      check(prefix.replace('--detectOpenHandles', '') + bad.join(' ')),
    ).toEqual([
      `${script}: unexpected ${names[0]}`,
      `${script}: missing --detectOpenHandles`,
      `${script}: missing ${names[1]}`,
      'test:missing',
    ]);
  });

  it('keeps external Rust consumers and ignored fixture tests on the Node-free hosts', () => {
    const workflow = `jobs:
  node-free:
    steps:
      - run: |
          cargo test --locked --manifest-path sdk/rust/Cargo.toml --release -p resident-apps -- --include-ignored
          python3 -B sdk/rust/tests/consumer.py --login-fixture "$RUNNER_TEMP/login-words"
          python3 -B sdk/rust/tests/git_consumers_test.py
          python3 -B sdk/rust/tests/git_consumers.py
  rust-runtime:
    steps:
      - name: SDK
        working-directory: sdk/rust
        run: |
          cargo test --locked --workspace --exclude resident-apps --all-features`;
    /** @param {string} source */
    function check(source) {
      /** @type {string[]} */
      const failures = [];
      selectors(
        new Map([
          ['package.json', '{}'],
          ['.github/workflows/ci.yml', source],
        ]),
        (_, line, rule, target) => {
          if (rule === 'rust-selector' || rule === 'node-free')
            failures.push(`${line} ${rule}: ${target}`);
        },
      );
      return failures;
    }
    expect(check(workflow)).toEqual([]);
    expect(
      check(
        workflow
          .replace('-- --include-ignored', '--all-features')
          .replace(' --exclude resident-apps', '')
          .replace('python3 -B sdk/rust/tests/git_consumers.py', 'true') +
          '\n      - run: python3 -B sdk/rust/tests/git_consumers.py',
      ),
    ).toEqual([
      '5 rust-selector: resident-apps defaults',
      '14 rust-selector: --exclude resident-apps',
      '1 node-free: sdk/rust/tests/git_consumers.py',
      '1 node-free: resident-apps -- --include-ignored',
    ]);
  });

  it('checks the working contents of real tracked files, including strict implementation roots', () => {
    const dir = mkdtempSync(path.join(process.cwd(), 'tmp-layout-'));
    /** @param {string} name @param {string|Uint8Array} text */
    function write(name, text) {
      const file = path.join(dir, name);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
    try {
      execFileSync('git', ['init', '-q'], { cwd: dir });
      write('src/app.d.ts', 'export {};');
      write('src/app.js', 'export {};');
      write('src/single-node-deployment.d.ts', 'export {};');
      write('src/single-node-deployment.js', 'export {};');
      write('src/host/use.js', "import '../contracts/id.js';");
      write('src/contracts/id.js', 'export {};');
      write('conformance/v1/probe.go', 'const f = "scripts/missing.py"');
      write('engines/blood/main.blood', '"src/core/old.js"');
      write('engines/blood/target/tool', 'output');
      write('engines/blood/compiler', Buffer.from('7f454c460201', 'hex'));
      write('sdk/go/handler', Buffer.from('cffaedfe', 'hex'));
      write('experiments/blood-runtime/trace-driver', '#!/bin/sh\nexit 0');
      write('conformance/v1/input.raw', 'src/core/old.js');
      write('conformance/v1/big.raw', 'x'.repeat(65537));
      write(
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: { strict: true, allowJs: true, checkJs: true },
          include: ['src/**/*'],
        }),
      );
      write(
        'tsconfig.app-implementation.json',
        JSON.stringify({
          extends: './tsconfig.json',
          include: [],
          files: ['src/app.js', 'src/single-node-deployment.js'],
        }),
      );
      execFileSync('git', ['add', '--all'], { cwd: dir });
      expect(
        checkLayout(dir).errors.filter((message) =>
          /fixture-size|portable-output|stale-path|caller-path/u.test(message),
        ),
      ).toEqual([
        expect.stringContaining('big.raw:1 [conformance] fixture-size'),
        expect.stringContaining('compiler:1 [engines] portable-output'),
        expect.stringContaining('handler:1 [sdk] portable-output'),
        expect.stringContaining('tool:1 [engines] portable-output'),
        expect.stringContaining('probe.go:1 [conformance] caller-path'),
        expect.stringContaining('main.blood:1 [engines] stale-path'),
      ]);
      const relevant = () =>
        checkLayout(dir).errors.filter((message) =>
          /implementation-root|untracked-or-wrong-case|strict-root|dependency:|ignored-output/u.test(
            message,
          ),
        );
      expect(relevant()).toEqual([]);
      write(
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: { strict: true, allowJs: true, checkJs: true },
          include: ['src/**/*.js', 'src/app.d.ts'],
        }),
      );
      write(
        'src/host/use.js',
        "import '../contracts/ID.js';\nimport './other.js';",
      );
      write('src/host/other.js', 'export {};');
      write(
        'tsconfig.app-implementation.json',
        JSON.stringify({
          extends: './tsconfig.json',
          include: [],
          files: ['src/app.d.ts', 'src/single-node-deployment.js'],
        }),
      );
      write('.gitignore', 'id.js\n');
      expect(relevant()).toEqual([
        expect.stringContaining('ignored-output: src/contracts/id.js'),
        expect.stringContaining('implementation-root: src/app.js'),
        expect.stringContaining('strict-root: src/single-node-deployment.d.ts'),
        expect.stringContaining(
          'use.js:1 [host] untracked-or-wrong-case: ../contracts/ID.js',
        ),
        expect.stringContaining(
          'use.js:2 [host] untracked-or-wrong-case: ./other.js',
        ),
      ]);
      for (const ext of ['jsx', 'tsx'])
        write(
          `conformance/v1/helper.${ext}`,
          "export * from '../../src/contracts/id.js';",
        );
      execFileSync('git', ['add', 'conformance'], { cwd: dir });
      expect(relevant().filter((m) => m.includes('dependency:'))).toEqual([
        expect.stringContaining('helper.jsx:1 [conformance] dependency'),
        expect.stringContaining('helper.tsx:1 [conformance] dependency'),
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
