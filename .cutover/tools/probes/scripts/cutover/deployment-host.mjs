/* Cutover-only. A systemd user manager that outlives the process driving it. */

import {
  appendFileSync,
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

/**
 * Record a synthetic external effect synchronously, so killing the caller
 * right afterwards cannot lose it.
 * @param {string} file - JSON-lines log.
 * @param {Record<string, any>} effect - Effect in call order.
 */
export function recordEffect(file, effect) {
  appendFileSync(file, `${JSON.stringify(effect)}\n`, { mode: 0o600 });
}

/**
 * @param {string} file - JSON-lines log.
 * @returns {Record<string, any>[]} - Effects in call order.
 */
export function readEffects(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/**
 * @typedef HostState
 * @property {boolean} loaded - The manager has read the unit file.
 * @property {boolean} enabled - The unit starts at boot.
 * @property {'active'|'inactive'|'failed'} activeState - Unit state.
 * @property {number} starts - Start attempts, which also number the PIDs.
 * @property {string[]} broken - Artifacts that fail every start.
 * @property {{artifactId: string, revisionId: string, generation: number}|null} resident - Last release that became ready.
 */

/** @type {HostState} */
const INITIAL = {
  loaded: false,
  enabled: false,
  activeState: 'inactive',
  starts: 0,
  broken: [],
  resident: null,
};

/**
 * The manager only knows its own unit state. It reads the unit file and the
 * selected release from disk, as systemd and the resident would.
 * @param {{stateFile: string, effectsFile: string, layout: Readonly<Record<string, string>>}} options - Host files and service layout.
 * @returns {{execute: Function, readRuntimeState: Function, breakRelease: Function}} - Host adapters.
 */
export function createHost({ stateFile, effectsFile, layout }) {
  /** @returns {HostState} - Persisted state. */
  const read = () =>
    existsSync(stateFile)
      ? JSON.parse(readFileSync(stateFile, 'utf8'))
      : { ...INITIAL };
  /** @param {Partial<HostState>} changes - Changed unit state. */
  const write = (changes) => {
    const temporary = `${stateFile}.next`;
    writeFileSync(temporary, JSON.stringify({ ...read(), ...changes }), {
      mode: 0o600,
    });
    renameSync(temporary, stateFile);
  };
  const selected = () => {
    try {
      lstatSync(layout.currentLink);
    } catch {
      return null;
    }
    const artifactId = path.basename(readlinkSync(layout.currentLink));
    const { revisionId } = JSON.parse(
      readFileSync(
        path.join(layout.releasesRoot, artifactId, 'release.json'),
        'utf8',
      ),
    );
    return { artifactId, revisionId };
  };
  const mainPid = () => {
    const state = read();
    return state.activeState === 'active' ? 4000 + state.starts : 0;
  };

  /**
   * @param {string[]} args - `systemctl --user` arguments.
   * @returns {string} - Standard output.
   */
  function systemctl(args) {
    const [operation, unit] = args;
    if (operation === 'show' && args.includes('--property=UnitPath'))
      return `${path.dirname(layout.unitPath)}\n`;
    if (operation !== 'daemon-reload' && unit !== layout.unitName)
      throw new Error(`Unexpected unit: ${args.join(' ')}`);
    const state = read();
    if (operation === 'show') {
      return [
        `LoadState=${state.loaded ? 'loaded' : 'not-found'}`,
        `UnitFileState=${state.loaded ? (state.enabled ? 'enabled' : 'disabled') : ''}`,
        `ActiveState=${state.activeState}`,
        `SubState=${{ active: 'running', inactive: 'dead', failed: 'failed' }[state.activeState]}`,
        `Result=${state.activeState === 'failed' ? 'failed' : 'success'}`,
        `MainPID=${mainPid()}`,
        'ExecMainStatus=0',
        `FragmentPath=${state.loaded ? layout.unitPath : ''}`,
        'DropInPaths=',
        'NeedDaemonReload=no',
        '',
      ].join('\n');
    }
    recordEffect(effectsFile, {
      effect: 'systemctl',
      operation,
      release: selected()?.artifactId ?? null,
    });
    if (operation === 'daemon-reload')
      write({ loaded: existsSync(layout.unitPath) });
    else if (operation === 'enable') write({ enabled: true });
    else if (operation === 'start') {
      if (state.activeState === 'active') return '';
      const release = selected();
      const ready = release && !state.broken.includes(release.artifactId);
      write({
        activeState: ready ? 'active' : 'failed',
        starts: state.starts + 1,
        ...(ready
          ? {
              resident: {
                ...release,
                generation: (state.resident?.generation ?? 0) + 1,
              },
            }
          : {}),
      });
    } else if (operation === 'stop') {
      if (state.activeState === 'active') write({ activeState: 'inactive' });
    } else if (operation === 'reset-failed') {
      if (state.activeState === 'failed') write({ activeState: 'inactive' });
    } else throw new Error(`Unexpected systemctl call: ${args.join(' ')}`);
    return '';
  }

  return {
    /**
     * @param {string} command - Host command.
     * @param {string[]} args - Arguments.
     * @returns {Promise<{stdout: string, stderr: string}>} - Command output.
     */
    async execute(command, args) {
      if (command === 'loginctl') return { stdout: 'yes\n', stderr: '' };
      if (command !== 'systemctl' || args[0] !== '--user')
        throw new Error(`Unexpected host command: ${command}`);
      return { stdout: systemctl(args.slice(1)), stderr: '' };
    },
    /**
     * The lifecycle row names the last release that ran, which need not be the
     * selected one. A release that cannot start never replaces that row.
     * @returns {Promise<Record<string, any>|null>} - Resident observation.
     */
    async readRuntimeState() {
      const { resident, activeState } = read();
      if (!resident) return null;
      return activeState === 'active'
        ? {
            status: 'READY',
            ...resident,
            ownerKind: 'resident',
            ownerGeneration: resident.generation,
            session: 'active',
            processId: mainPid(),
            currentOwner: true,
          }
        : {
            status: 'STOPPED',
            ...resident,
            session: 'absent',
            currentOwner: false,
          };
    },
    /**
     * Make one release fail each start. If it is running, it fails now.
     * @param {string} artifactId - Release that cannot run.
     */
    breakRelease(artifactId) {
      const state = read();
      write({
        broken: [...state.broken, artifactId],
        ...(state.activeState === 'active' &&
        selected()?.artifactId === artifactId
          ? { activeState: 'failed' }
          : {}),
      });
    },
  };
}
