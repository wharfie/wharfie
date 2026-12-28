import { execFileSync } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { helperVariable } from '../src/cli/app/package-inputs/declaration.js';
import { readLocalStoreVolume } from '../src/core/lib/db/lmdb-volume.js';
import { assertArtifactId } from '../src/core/runtime/artifact-record.js';
import { createCanonicalJsonSha256Id } from '../src/core/runtime/content-id.js';
import { createLocalAppStorageLayout } from '../src/core/runtime/local-app-storage.js';
import { assertLogicalId } from '../src/core/runtime/logical-id.js';

/**
 * Keep every value literal, including spaces, quotes and shell metacharacters.
 * @param {string} value - One private profile value.
 * @returns {string} - One literal shell word.
 */
function quote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * @typedef {{directory: string, appId: string, label: string, home: string, dataRoot: string, appRoot: string, appRootVariable: string, artifactIds: string[], identityHash?: string, executableName?: string, accessCheck?: string[], helpers?: Record<string, string>}} LoginProfile
 * @typedef {{launcher: string, plist: string, binary: string, monitorPlist: string, health: string, accessPlist?: string}} LoginFiles
 */

/**
 * Translate the reviewed paths once, in a stable order so reordering a JSON
 * object in an upgrade plan leaves the launcher byte-for-byte identical.
 * The app checks each program by digest when it uses the binding.
 * @param {Record<string, string>} helpers - Logical names and absolute paths.
 * @returns {Record<string, string>} - Literal launcher variables.
 */
export function loginHelperBindings(helpers) {
  if (!helpers || typeof helpers !== 'object' || Array.isArray(helpers))
    throw new TypeError('Expected a map of login helper paths.');
  return Object.fromEntries(
    Object.keys(helpers)
      .sort()
      .map((name) => {
        const path = helpers[name];
        if (
          typeof path !== 'string' ||
          !isAbsolute(path) ||
          /\p{Cc}/u.test(path)
        )
          throw new TypeError('Expected an absolute login helper path.');
        return [helperVariable(name), path];
      }),
  );
}

/**
 * Compute the exact contents of a reference profile, including the physical
 * identity of each bound directory. Never writes, loads or runs any of it.
 * @param {LoginProfile} options - Reviewed bindings.
 * @param {(temporary: string) => void} [createTemporary] - Creates the private scratch directory once the options are valid.
 * @returns {{files: LoginFiles, supervisor: string, supervisorBytes: Buffer, script: string, jobs: Map<string, Record<string, any>>, storeBindingId: string | null, accessCommandId: string | null}} - Expected files, launchd jobs and optional upgrade bindings.
 */
export function renderMacOSLoginAgent(options, createTemporary) {
  const {
    directory,
    appId,
    label,
    home,
    dataRoot,
    appRoot,
    appRootVariable,
    artifactIds,
    identityHash,
    executableName = 'app',
    accessCheck,
    helpers = {},
  } = options;
  assertLogicalId(appId);
  const uid = process.geteuid?.();
  if (
    process.platform !== 'darwin' ||
    !uid ||
    !Array.isArray(artifactIds) ||
    artifactIds.length === 0 ||
    artifactIds.length > 2 ||
    !/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,126}$/.test(label) ||
    // macOS may show this basename in consent prompts. Keep it distinct
    // from the profile's dotted files and private scratch directory.
    typeof executableName !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,62}$/.test(executableName) ||
    executableName.endsWith(' ') ||
    executableName.toLowerCase() === 'tmp' ||
    !/^[A-Z][A-Z0-9_]*_(HOME|ROOT)$/.test(appRootVariable) ||
    appRootVariable.startsWith('WHARFIE_') ||
    (identityHash !== undefined && !/^[a-fA-F0-9]{40}$/.test(identityHash)) ||
    // One read-only command of the application, never an operator command.
    (accessCheck !== undefined &&
      (!Array.isArray(accessCheck) ||
        accessCheck.length === 0 ||
        !/^[a-z][a-z0-9-]*$/.test(accessCheck[0]) ||
        accessCheck[0] === 'wharfie' ||
        accessCheck.some(
          (word) => typeof word !== 'string' || /\p{Cc}/u.test(word),
        )))
  ) {
    throw new Error('Invalid macOS login agent configuration.');
  }
  // A valid ad-hoc signature alone would also accept an unrelated executable.
  // Require the reviewed build, allowing a second exact ID during a handoff.
  const hashes = Array.from(artifactIds, (id) => {
    assertArtifactId(id);
    return Buffer.from(id.slice('waf1_'.length), 'base64url').toString('hex');
  });
  const bindings = loginHelperBindings(helpers);
  const roots = {
    HOME: home,
    WHARFIE_DATA_ROOT: dataRoot,
    [appRootVariable]: appRoot,
  };
  const owner = BigInt(uid);
  const temporary = join(directory, 'tmp');
  const privateRoots = new Set([directory, dataRoot, appRoot, temporary]);
  /**
   * @param {string} path - One literal directory in the private profile.
   * @returns {string} - Shell check against the physical directory.
   */
  function pinDirectory(path) {
    const stats = lstatSync(path, { bigint: true });
    if (
      !stats.isDirectory() ||
      stats.uid !== owner ||
      (stats.mode & (privateRoots.has(path) ? 0o077n : 0o022n)) !== 0n ||
      /\p{Cc}/u.test(path) ||
      realpathSync(path) !== path
    )
      throw new Error(
        'Expected canonical, owner-controlled login directories.',
      );
    // macOS stat defaults to lstat. A missing path, symlink or new volume
    // must not transparently select an empty replacement store.
    const pin = `${uid}:${stats.dev}:${stats.ino}:${(stats.mode & 0o7777n).toString(8)}`;
    return `[ "$(/usr/bin/stat -f '%u:%d:%i:%Lp' ${quote(path)} 2>/dev/null)" = ${quote(pin)} ] || refuse`;
  }
  const checks = Array.from(
    new Set([directory, ...Object.values(roots)]),
    pinDirectory,
  );
  const launcher = join(directory, 'launch.sh');
  const parent = join(directory, 'supervise-local-worker.sh');
  const binary = join(directory, executableName);
  const plist = join(directory, `${label}.plist`);
  const monitorPlist = join(directory, `${label}.doctor.plist`);
  const health = join(directory, 'health.json');
  // Fresh installations have no stores yet. A two-release launcher rendered
  // for an existing worker also pins the volumes used by local supervision.
  // Never open the data or lock files; both can be held by the live worker.
  const layout = createLocalAppStorageLayout({ appId, dataRoot });
  const stores = [];
  const upgrade = artifactIds.length === 2;
  let pins = null;
  if (upgrade && lstatSync(layout.stateRoot, { throwIfNoEntry: false })) {
    for (const path of [
      join(dataRoot, 'applications'),
      layout.appRoot,
      layout.stateRoot,
    ])
      stores.push(pinDirectory(path));
    for (const path of [layout.controlPath, layout.applicationStatePath])
      stores.push(pinDirectory(path));
    pins = readLocalStoreVolume(layout);
    for (const { root, data, lock } of pins.stores) {
      privateRoots.add(root[0]);
      stores.push(pinDirectory(root[0]));
      for (const [file, dev, ino] of [data, lock]) {
        const mode = lstatSync(file, { bigint: true }).mode & 0o7777n;
        const pin = `${uid}:${dev}:${ino}:1:${mode.toString(8)}`;
        stores.push(
          `[ "$(/usr/bin/stat -f '%u:%d:%i:%l:%Lp' ${quote(file)} 2>/dev/null)" = ${quote(pin)} ] || refuse`,
        );
      }
    }
  }
  createTemporary?.(temporary);
  checks.push(pinDirectory(temporary));
  const storeBindingId = pins
    ? createCanonicalJsonSha256Id({
        domain: 'wharfie:macos-upgrade-stores:v1',
        prefix: 'wms1',
        value: [...checks, ...stores, pins.volume],
      })
    : null;
  const environment = {
    ...roots,
    ...bindings,
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    TMPDIR: temporary,
  };
  const accessCommandId = accessCheck
    ? createCanonicalJsonSha256Id({
        domain: 'wharfie:macos-access-command:v1',
        prefix: 'wac1',
        value: { binary, argv: accessCheck, environment },
      })
    : null;
  const signature =
    identityHash === undefined
      ? ''
      : `${quote(`-R=identifier "io.wharfie.app.${appId}" and certificate leaf = H"${identityHash}"`)} `;
  const run = `/usr/bin/env -i ${Object.entries(environment)
    .map(([name, value]) => quote(`${name}=${value}`))
    .join(' ')}`;
  // Keep packaged command output unchanged, including for older releases.
  // Finish the JSON envelope only on an expected exit and stable store pins.
  const capture = storeBindingId
    ? `  capture)
    case "$#:\${2-}:\${3-}" in
      2:doctor:) set -- doctor --json ;;
      2:admission:) set -- admission status --json ;;
      3:admission:--timing) set -- admission status --timing --json ;;
      *) refuse ;;
    esac
    captured=$(/bin/date +%s) || refuse
    printf '{"report":'
    result=0
    ${run} "$binary" wharfie "$@" || result=$?
    case "$1:$result" in doctor:0|doctor:2|admission:0) ;; *) exit "$result" ;; esac
    check_stores
    printf ',"storeBindingId":"${storeBindingId}","capturedAt":%s000}\\n' "$captured"
    exit "$result"
    ;;
`
    : '';
  // A terminal has its own privacy context, so only the login job may answer.
  // Date the start of the check. A consent prompt can outlive a replacement.
  const accessBinding = storeBindingId
    ? `"storeBindingId":"${storeBindingId}","accessCommandId":"${accessCommandId}",`
    : '';
  const access =
    accessCheck === undefined
      ? ''
      : `  access)
    [ "$#" -eq 1 ] && [ "\${XPC_SERVICE_NAME-}" = ${quote(`${label}.access`)} ] || refuse
    target="./access.\${digest%% *}.json"
    [ ! -L "$target" ] && [ ! -d "$target" ] || refuse
    /bin/rm -f "$target"
    system=$(/usr/bin/sw_vers -buildVersion) || refuse
    answer=$(/usr/bin/mktemp ./tmp/access.XXXXXXXX) || refuse
    report=$(/usr/bin/mktemp ./tmp/access.XXXXXXXX) || refuse
    trap '/bin/rm -f "$answer" "$report"' EXIT
    result=0
    started=$(/bin/date +%s) || refuse
    ${run} "$binary" ${accessCheck.map(quote).join(' ')} >"$answer" || result=$?
    ${storeBindingId ? 'check_stores\n    ' : ''}printf '{"permissions":' >"$report"
    if [ "$result" -eq 0 ] && [ -s "$answer" ]; then /bin/cat "$answer" >>"$report"; else echo null >>"$report"; fi
    printf ',"schemaVersion":1,"kind":"wharfie.macos-access-check",${accessBinding}"job":"%s","artifactDigest":"%s","osBuild":"%s","observedAt":%s000,"exitCode":%s}\\n' \\
      "$XPC_SERVICE_NAME" "\${digest%% *}" "$system" "$started" "$result" >>"$report"
    [ ! -L "$target" ] && [ ! -d "$target" ] || refuse
    /bin/mv -f "$report" "$target"
    exit "$result"
    ;;
`;
  const script = `#!/bin/sh
set -eu
umask 077
refuse() { echo 'recovery-required: check the login binding and executable.' >&2; exit 78; }
[ "$(/usr/bin/id -u)" = ${uid} ] || refuse
${Object.entries(roots)
  .map(
    ([name, value]) =>
      `[ "\${${name}+set}" != set ] || [ "$${name}" = ${quote(value)} ] || refuse`,
  )
  .join('\n')}
${checks.join('\n')}
cd ${quote(directory)} || refuse
binary=${quote(binary)}
[ -f "$binary" ] && [ -x "$binary" ] && [ ! -L "$binary" ] || refuse
[ "$(/usr/bin/stat -f '%u:%l:%Lp' "$binary" 2>/dev/null)" = '${uid}:1:700' ] || refuse
digest=$(/usr/bin/env -i /usr/bin/openssl dgst -sha256 -r "$binary" 2>/dev/null) || refuse
case "\${digest%% *}" in
  ${hashes.join('|')}) ;;
  *) refuse ;;
esac
/usr/bin/codesign --verify --strict ${signature}"$binary" >/dev/null 2>&1 || refuse
${storeBindingId ? `check_stores() {\n${stores.join('\n')}\n}\ncheck_stores\n` : ''}case "\${1-}" in
  monitor)
    [ "$#" -eq 1 ] || refuse
    report=$(/usr/bin/mktemp ./tmp/health.XXXXXXXX) || refuse
    trap '/bin/rm -f "$report"' EXIT
    result=0
    ${run} "$binary" wharfie doctor --require-supervisor --json >"$report" || result=$?
    case "$result" in 0|2) ;; *) exit "$result" ;; esac
    [ -s "$report" ] && [ ! -L ./health.json ] && [ ! -d ./health.json ] || refuse
    /bin/mv -f "$report" ./health.json
    exit "$result"
    ;;
${access}${capture}  worker)
    ${upgrade && !pins ? 'refuse' : '[ "$#" -eq 1 ] || refuse'}
    session=$(/usr/bin/mktemp -d ${quote(join(directory, 'session.XXXXXXXX'))}) || refuse
    set -- /bin/sh ${quote(parent)} ${quote(launcher)} --enroll-supervisor "$session/worker.json"
    ;;
  wharfie)
    # The parent re-enters this check on each launch, including replacement.
    [ "$#" -eq 4 ] && [ "$2" = worker ] || refuse
    case "$3" in --enroll-supervisor|--supervised) ;; *) refuse ;; esac
    ${pins ? `set -- "$binary" "$1" "$2" "$3" "volume:${pins.volume}:$4"` : upgrade ? 'refuse' : 'set -- "$binary" "$@"'}
    ;;
  ops)
    shift
    case "\${1-}" in ''|-*|worker) refuse ;; esac
    set -- "$binary" wharfie "$@"
    ;;
  *) refuse ;;
esac
exec ${run} "$@"
`;
  const definition = {
    Label: label,
    ProgramArguments: ['/bin/sh', launcher, 'worker'],
    WorkingDirectory: directory,
    EnvironmentVariables: environment,
    LimitLoadToSessionType: 'Aqua',
    RunAtLoad: true,
    KeepAlive: false,
    ExitTimeOut: 90,
    Umask: 0o077,
    StandardOutPath: join(directory, 'worker.out'),
    StandardErrorPath: join(directory, 'worker.err'),
  };
  // Separate jobs: the observer must outlive a stopped supervisor, and must
  // never restart it. A periodic check publishes just the latest observation.
  // Without a live host it reads the store directly and excludes a writer, so
  // never start it at login beside the worker.
  const monitor = {
    ...definition,
    Label: `${label}.doctor`,
    ProgramArguments: ['/bin/sh', launcher, 'monitor'],
    RunAtLoad: false,
    StartInterval: 300,
    StandardOutPath: '/dev/null',
    StandardErrorPath: '/dev/null',
  };
  /** @type {LoginFiles} */
  const files = { launcher, plist, binary, monitorPlist, health };
  /** @type {Map<string, Record<string, any>>} */
  const jobs = new Map();
  jobs.set(plist, definition);
  jobs.set(monitorPlist, monitor);
  if (accessCheck) {
    // Started on request, so macOS attributes the check to the login session.
    files.accessPlist = join(directory, `${label}.access.plist`);
    jobs.set(files.accessPlist, {
      ...definition,
      Label: `${label}.access`,
      ProgramArguments: ['/bin/sh', launcher, 'access'],
      RunAtLoad: false,
      StandardOutPath: '/dev/null',
      StandardErrorPath: '/dev/null',
    });
  }
  return {
    files,
    supervisor: parent,
    supervisorBytes: readFileSync(
      new URL('./supervise-local-worker.sh', import.meta.url),
    ),
    script,
    jobs,
    storeBindingId,
    accessCommandId,
  };
}

/**
 * Prepare an offline reference profile in an existing private directory.
 * Nothing is installed or loaded. The operator and agent share one launcher;
 * replacing the executable never changes the selected storage or user. As with the
 * reference parent, the enclosing private deployment is trusted.
 * @param {LoginProfile} options - Reviewed absolute local bindings and exact eligible package receipts.
 * @returns {LoginFiles} - Files to review before activation.
 */
export function prepareMacOSLoginAgent(options) {
  const { files, supervisor, supervisorBytes, script, jobs } =
    renderMacOSLoginAgent(options, (temporary) => {
      mkdirSync(temporary, { mode: 0o700 });
    });
  /**
   * @param {Record<string, unknown>} job - Reviewed launchd job.
   * @returns {Buffer} - XML plist.
   */
  const xml = (job) =>
    execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', '-'], {
      input: JSON.stringify(job),
      timeout: 5000,
    });
  writeFileSync(supervisor, supervisorBytes, { flag: 'wx', mode: 0o600 });
  writeFileSync(files.launcher, script, { flag: 'wx', mode: 0o700 });
  for (const [path, job] of jobs)
    writeFileSync(path, xml(job), { flag: 'wx', mode: 0o600 });
  return files;
}
