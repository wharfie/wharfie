// Reserve the last slot as a persistent overflow stop. A truncated search
// must never count as evidence that every conflicting ID has disappeared.
export const AWS_UNTRACKED_ID_LIMIT = 128;

/**
 * Keep search constraints separate from authenticated resources. A page can
 * fill an empty slot, but never replace an ID. Competing IDs (or any ID if
 * there is no launch fence) require independent negative reads on retry.
 * @param {{
 *   instanceId: string|null, rootVolumeId: string|null, paired: boolean,
 *   recordComputeObservation?: Function, recordUntrackedIds?: Function,
 * }} options - Durable IDs and journal ports.
 * @returns {{
 *   readonly instanceId: string|null, readonly rootVolumeId: string|null,
 *   remember: (ids: Readonly<string[]>, source: string) => Promise<'instance'|'rootVolume'|null>,
 *   rememberUntracked: (ids: Readonly<string[]>) => Promise<void>
 * }} - Monotone constraints for this operation.
 */
export function createAwsSingleNodeInventoryGuard(options) {
  let { instanceId, rootVolumeId } = options;
  return {
    get instanceId() {
      return instanceId;
    },
    get rootVolumeId() {
      return rootVolumeId;
    },
    /**
     * A conflicting ID may lead to another ID. Never fill a launch slot
     * from this search, even if the original observation had no mapping.
     * @param {Readonly<string[]>} ids - Validated provider IDs.
     * @returns {Promise<void>} - Recorded constraints.
     */
    async rememberUntracked(ids) {
      const extra = ids.filter(
        (id) => id !== instanceId && id !== rootVolumeId,
      );
      if (extra.length && options.recordUntrackedIds)
        await Reflect.apply(options.recordUntrackedIds, undefined, [
          Object.freeze(extra.sort().slice(0, AWS_UNTRACKED_ID_LIMIT)),
        ]);
    },
    /**
     * @param {Readonly<string[]>} ids - Validated provider ID strings.
     * @param {string} source - EC2 collection name.
     * @returns {Promise<'instance'|'rootVolume'|null>} - Conflicting slot, if any.
     */
    async remember(ids, source) {
      const instances = ids.filter((id) => id.startsWith('i-'));
      const disks = ids.filter((id) => id.startsWith('vol-'));
      const nextInstance = options.paired
        ? (instanceId ?? instances[0] ?? null)
        : null;
      const nextDisk = options.paired
        ? (rootVolumeId ?? disks[0] ?? null)
        : null;
      const extra = ids.filter(
        (id) =>
          id !== nextInstance &&
          id !== nextDisk &&
          // An unexpected attachment blocks the disk, but a foreign host
          // need not be destroyed for that disk to become safely detached.
          !(source === 'Volumes' && instanceId !== null && id.startsWith('i-')),
      );
      const untracked = Object.freeze(
        extra.sort().slice(0, AWS_UNTRACKED_ID_LIMIT),
      );
      if (nextInstance !== instanceId || nextDisk !== rootVolumeId) {
        // Commit all IDs from one page atomically, including conflicts.
        if (options.recordComputeObservation)
          await Reflect.apply(options.recordComputeObservation, undefined, [
            Object.freeze({ instanceId: nextInstance, rootVolumeId: nextDisk }),
            ...(untracked.length ? [untracked] : []),
          ]);
        instanceId = nextInstance;
        rootVolumeId = nextDisk;
      } else if (untracked.length && options.recordUntrackedIds)
        await Reflect.apply(options.recordUntrackedIds, undefined, [untracked]);
      if (instances.some((id) => id !== instanceId)) return 'instance';
      if (disks.some((id) => id !== rootVolumeId)) return 'rootVolume';
      return null;
    },
  };
}
