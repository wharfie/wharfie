// Reserve the last slot as a persistent overflow stop. A truncated search
// must never count as evidence that every conflicting ID has disappeared.
export const AWS_UNTRACKED_ID_LIMIT = 128;

/**
 * Only exclude a known Linux HVM data slot distinct from both root names.
 * An alias, unknown device or malformed name is a lookup constraint, never
 * evidence that a disk belongs to this deployment.
 * @param {unknown} device - EC2 mapping or attachment name.
 * @param {unknown} planned - Image root device.
 * @param {unknown} [reported] - Instance root, sometimes missing on termination.
 * @returns {boolean} - Whether the disk could be the root.
 */
export function isAwsSingleNodePossibleRoot(device, planned, reported) {
  if (typeof device !== 'string') return true;
  // AttachVolume accepts both /dev/sdh and bare names such as xvdh.
  const data = /^(?:\/dev\/)?(?:sd([b-z])|xvd([b-z]|[a-c][a-z]|d[a-x]))$/u.exec(
    device,
  );
  if (!data) return true;
  for (const name of reported === undefined ? [planned] : [planned, reported]) {
    if (typeof name !== 'string') return true;
    // Compare the whole device across sd/xvd aliases and partitions.
    const root = /^(?:\/dev\/)?(?:sd|xvd)([a-z]{1,2})(?:[1-9][0-9]*)?$/u.exec(
      name,
    );
    if (!root || root[1] === (data[1] ?? data[2])) return true;
  }
  return false;
}

/**
 * Join root hints within one EC2 inventory read. A later projection may
 * identify an earlier data slot as the root even if its own mappings have
 * disappeared. Emit that disk before validating or rejecting the new page.
 * @param {unknown} planned - Image root device.
 * @param {number} limit - Maximum number of deferred mappings.
 * @returns {{reportedRoots: Map<string, unknown>, observe: (instance: Record<string, any>, remember: (id: unknown) => void) => void}} - Search-only observations.
 */
export function createAwsSingleNodeRootInventory(planned, limit) {
  /** @type {Map<string, unknown>} */
  const reportedRoots = new Map();
  /** @type {Map<string, {device: string, id: unknown}[]>} */
  const deferred = new Map();
  let count = 0;
  return {
    reportedRoots,
    observe(instance, remember) {
      const {
        InstanceId: host,
        RootDeviceName: reported,
        BlockDeviceMappings: mappings,
      } = instance;
      const prior = reportedRoots.get(host);
      if (reported !== undefined && prior !== reported && prior !== null) {
        // Once projections disagree, no slot is unambiguously unrelated.
        const current = prior === undefined ? reported : null;
        reportedRoots.set(host, current);
        for (const { device, id } of deferred.get(host) ?? [])
          if (isAwsSingleNodePossibleRoot(device, planned, current))
            remember(id);
      }
      if (!Array.isArray(mappings)) return;
      for (const mapping of mappings) {
        const device = mapping?.DeviceName;
        const id = mapping?.Ebs?.VolumeId;
        if (
          count >= limit ||
          isAwsSingleNodePossibleRoot(device, planned, reportedRoots.get(host))
        ) {
          remember(id);
          continue;
        }
        const pending = deferred.get(host) ?? [];
        pending.push({ device, id });
        deferred.set(host, pending);
        count++;
      }
    },
  };
}

/**
 * Only for attachment.instance-id results. A retained data disk blocks the
 * current check like any other attachment, but its mere existence after
 * detach should not block cleanup. Never discount tag or ID search hits.
 * @param {unknown} volume - Raw EC2 volume.
 * @param {{
 *   instanceIds: Readonly<string[]>, rootDeviceName: string,
 *   availabilityZone: string, pinnedVolumeIds: Readonly<string[]>,
 *   reportedRoots?: Map<string, unknown>
 * }} context - Exact attachment query, planned root and protected disk IDs.
 * @returns {boolean} - Whether the attachment is unambiguously unrelated.
 */
export function isAwsSingleNodeUnrelatedDataDisk(volume, context) {
  if (!isRecord(volume)) return false;
  // EC2 can omit the tag set on an untagged volume. Malformed sets and
  // even partial ownership tags must still keep the ID under investigation.
  const { VolumeId, Attachments, Tags = [] } = volume;
  if (
    typeof VolumeId !== 'string' ||
    !/^vol-[0-9a-f]{8,32}$/u.test(VolumeId) ||
    context.pinnedVolumeIds.includes(VolumeId) ||
    volume.AvailabilityZone !== context.availabilityZone ||
    volume.State !== 'in-use' ||
    (volume.MultiAttachEnabled !== undefined &&
      volume.MultiAttachEnabled !== false) ||
    !Array.isArray(Attachments) ||
    Attachments.length !== 1 ||
    !Array.isArray(Tags)
  )
    return false;
  const attachment = Attachments[0];
  if (
    !isRecord(attachment) ||
    typeof attachment.InstanceId !== 'string' ||
    !/^i-[0-9a-f]{8,32}$/u.test(attachment.InstanceId) ||
    !context.instanceIds.includes(attachment.InstanceId) ||
    attachment.VolumeId !== VolumeId ||
    attachment.DeleteOnTermination !== false ||
    !['attaching', 'attached', 'detaching'].includes(attachment.State) ||
    isAwsSingleNodePossibleRoot(
      attachment.Device,
      context.rootDeviceName,
      context.reportedRoots?.get(attachment.InstanceId),
    )
  )
    return false;

  const keys = new Set();
  for (const tag of Tags) {
    if (
      !isRecord(tag) ||
      typeof tag.Key !== 'string' ||
      !tag.Key ||
      typeof tag.Value !== 'string' ||
      keys.has(tag.Key) ||
      /^wharfie:/iu.test(tag.Key) ||
      (tag.Key === 'Name' && /^wharfie-/iu.test(tag.Value))
    )
      return false;
    keys.add(tag.Key);
  }
  return true;
}

/**
 * @param {unknown} value - EC2 record candidate.
 * @returns {value is Record<string, any>} - Plain data record.
 */
function isRecord(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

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
 *   rememberUntracked: (ids: Readonly<string[]>, source: string) => Promise<void>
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
     * @param {string} source - EC2 collection name.
     * @returns {Promise<void>} - Recorded constraints.
     */
    async rememberUntracked(ids, source) {
      // An untracked disk can move to a rescue host. The volume hit still
      // blocks this read, but its host is not a candidate launch instance.
      const extra = ids.filter(
        (id) =>
          id !== instanceId &&
          id !== rootVolumeId &&
          !(source === 'Volumes' && id.startsWith('i-')),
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
          !(
            source === 'Volumes' &&
            (!options.paired || instanceId !== null) &&
            id.startsWith('i-')
          ),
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
