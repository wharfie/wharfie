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
import { assertArtifactId } from '../src/core/runtime/artifact-record.js';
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
 * Prepare an offline reference profile in an existing private directory.
 * Nothing is installed or loaded. The operator and agent share one launcher;
 * replacing the executable never changes the selected storage or user. As with the
 * reference parent, the enclosing private deployment is trusted.
 * @param {{directory: string, appId: string, label: string, home: string, dataRoot: string, appRoot: string, appRootVariable: string, artifactIds: string[], identityHash?: string, executableName?: string, helpers?: Record<string, string>}} options - Reviewed absolute local bindings and exact eligible package receipts.
 * @returns {{launcher: string, plist: string, binary: string, monitorPlist: string, health: string}} - Files to review before activation.
 */
export function prepareMacOSLoginAgent(options) {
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
    !helpers ||
    typeof helpers !== 'object' ||
    Array.isArray(helpers) ||
    Object.values(helpers).some(
      (path) =>
        typeof path !== 'string' || !isAbsolute(path) || /\p{Cc}/u.test(path),
    )
  ) {
    throw new Error('Invalid macOS login agent configuration.');
  }
  // A valid ad-hoc signature alone would also accept an unrelated executable.
  // Require the reviewed build, allowing a second exact ID during a handoff.
  const hashes = Array.from(artifactIds, (id) => {
    assertArtifactId(id);
    return Buffer.from(id.slice('waf1_'.length), 'base64url').toString('hex');
  });
  // The launcher clears every other variable, so one added to the plist by
  // hand never reaches the worker. The app checks each program by digest.
  const bindings = Object.fromEntries(
    Object.entries(helpers).map(([name, path]) => [helperVariable(name), path]),
  );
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
  mkdirSync(temporary, { mode: 0o700 });
  checks.push(pinDirectory(temporary));
  const environment = {
    ...roots,
    ...bindings,
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    TMPDIR: temporary,
  };
  const signature =
    identityHash === undefined
      ? ''
      : `${quote(`-R=identifier "io.wharfie.app.${appId}" and certificate leaf = H"${identityHash}"`)} `;
  const run = `/usr/bin/env -i ${Object.entries(environment)
    .map(([name, value]) => quote(`${name}=${value}`))
    .join(' ')}`;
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
case "\${1-}" in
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
  worker)
    [ "$#" -eq 1 ] || refuse
    session=$(/usr/bin/mktemp -d ${quote(join(directory, 'session.XXXXXXXX'))}) || refuse
    set -- /bin/sh ${quote(parent)} ${quote(launcher)} --enroll-supervisor "$session/worker.json"
    ;;
  wharfie)
    # The parent re-enters this check on each launch, including replacement.
    [ "$#" -eq 4 ] && [ "$2" = worker ] || refuse
    case "$3" in --enroll-supervisor|--supervised) ;; *) refuse ;; esac
    set -- "$binary" "$@"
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
  /**
   * @param {Record<string, unknown>} job - Reviewed launchd job.
   * @returns {Buffer} - XML plist.
   */
  const xml = (job) =>
    execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', '-'], {
      input: JSON.stringify(job),
      timeout: 5000,
    });
  writeFileSync(
    parent,
    readFileSync(new URL('./supervise-local-worker.sh', import.meta.url)),
    { flag: 'wx', mode: 0o600 },
  );
  writeFileSync(launcher, script, { flag: 'wx', mode: 0o700 });
  writeFileSync(plist, xml(definition), { flag: 'wx', mode: 0o600 });
  writeFileSync(monitorPlist, xml(monitor), { flag: 'wx', mode: 0o600 });
  return { launcher, plist, binary, monitorPlist, health };
}
