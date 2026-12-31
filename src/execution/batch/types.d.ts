type Awaitable<T> = T | Promise<T>;

/**
 * One job. Both strings are 1 to 512 UTF-8 bytes without NUL.
 * `key` orders the queue. `workId` names the exact content to process, such as
 * a content digest: a key that later carries another workId is reported as
 * changed and never run.
 */
export type BatchItem = {
  readonly key: string;
  readonly workId: string;
};

/**
 * - `unstarted`: visited, and no effect was started for this key.
 * - `started`: an effect may have happened. Written before every effect.
 * - `completed`: the effect was confirmed.
 */
export type BatchCheckpointState = 'unstarted' | 'started' | 'completed';

export type BatchCheckpoint = BatchItem & {
  readonly queue: string;
  /** 1 for a key's first checkpoint, then one more on every write. */
  readonly revision: number;
  readonly state: BatchCheckpointState;
};

/** Exclusive use of one queue, from acquire until release. */
export interface BatchLease {
  /** Key of the last checkpoint written to this queue, or null if none. */
  readonly after: string | null;
  /** The saved checkpoint with all its fields, or null if there is none. */
  read(key: string): Awaitable<BatchCheckpoint | null>;
  /**
   * If the stored revision for `next.key` equals `expectedRevision` (null means
   * no checkpoint) and this lease is still the holder, durably replace the
   * checkpoint and move `after` to `next.key` in one atomic step, then return
   * true. Otherwise change nothing and return false. Throw when the outcome is
   * unknown.
   */
  compareAndSet(
    expectedRevision: number | null,
    next: BatchCheckpoint,
  ): Awaitable<boolean>;
  /** Called once, after every callback of the pass has settled. */
  release(): Awaitable<void>;
}

export interface BatchStore {
  /**
   * Take the queue without waiting, or return null while another holder has
   * it. A lease must not expire while its holder may still be running.
   */
  acquire(queue: string): Awaitable<BatchLease | null>;
}

export type BatchItemContext = BatchItem & {
  readonly queue: string;
  /** The same for every attempt at this queue, key and workId. */
  readonly operationId: string;
  /** Aborts on cancellation and when the item or total budget runs out. */
  readonly signal: AbortSignal;
};

/**
 * - `committed`: the destination proves this exact work happened.
 * - `safe-to-run`: starting now cannot repeat the work. Either it is absent and
 *   no earlier attempt can still land, or the destination ignores a repeated
 *   operationId.
 * - `unknown`: anything else.
 */
export type BatchVerification = 'committed' | 'safe-to-run' | 'unknown';

export type BatchVerificationContext = BatchItemContext & {
  /**
   * `initial` before a first effect, `recovery` when an earlier effect may have
   * happened, `result` after an effect resolved.
   */
  readonly phase: 'initial' | 'recovery' | 'result';
};

export interface ResumableBatchOptions {
  readonly store: BatchStore;
  /** Stable queue name, 1 to 512 UTF-8 bytes without NUL. */
  readonly queue: string;
  /** Most keys to visit in this pass, including completed ones. */
  readonly maxItems: number;
  /**
   * Cooperative time limit for the whole pass. Store calls, including acquire
   * and release, are awaited to settlement and can outlast this limit.
   */
  readonly totalBudgetMs: number;
  /** Time for one item's `verify` and `perform` calls together. */
  readonly itemBudgetMs: number;
  /**
   * How long to wait for a callback to settle once its signal aborts, before
   * returning `unsettled`. Defaults to 100.
   */
  readonly settleGraceMs?: number;
  readonly signal?: AbortSignal;
  /** The first key after `after` in UTF-8 byte order, or null at the end. */
  readonly next: (cursor: {
    readonly after: string | null;
    readonly signal: AbortSignal;
  }) => Awaitable<BatchItem | null>;
  /** Resolve only once the effect is committed. Otherwise reject. */
  readonly perform: (item: BatchItemContext) => Awaitable<void>;
  /**
   * Read the destination without changing it. Without this check, an item whose
   * effect may have happened stays blocked.
   */
  readonly verify?: (
    item: BatchVerificationContext,
  ) => Awaitable<BatchVerification>;
}

/** Counts for one pass. Never holds keys, work IDs, errors or content. */
export type BatchCounts = {
  /**
   * Keys visited: the sum of completed, skipped, changed, deferred, blocked and
   * uncertain.
   */
  readonly visited: number;
  /** Effects started. */
  readonly attempted: number;
  /** Confirmed in this pass. */
  readonly completed: number;
  /** The part of completed that `verify` proved without a new effect. */
  readonly recovered: number;
  /** Already completed by an earlier pass. */
  readonly skipped: number;
  /** The key now carries different work. Nothing ran. */
  readonly changed: number;
  /** No effect was ever started. A later pass may start it. */
  readonly deferred: number;
  /** An earlier effect is unproven, so nothing ran. */
  readonly blocked: number;
  /**
   * An effect was started in this pass and is unproven, or the store refused to
   * save the item's outcome (`store-conflict`).
   */
  readonly uncertain: number;
  /** The part of deferred, blocked and uncertain that ran out of time. */
  readonly timedOut: number;
};

/** Why a pass ended, with its counts. Plain JSON. */
export type BatchProgress = BatchCounts & {
  /**
   * - `exhausted`: every key was visited once in this pass.
   * - `item-limit`, `total-budget`, `aborted`: a limit or the caller ended it.
   * - `unsettled`: a callback ignored its aborted signal and may still be
   *   running. The queue stays held until it settles or the process ends.
   * - `busy`: another holder has the queue.
   * - `store-conflict`: a compare-and-set was refused.
   */
  readonly reason:
    | 'exhausted'
    | 'item-limit'
    | 'total-budget'
    | 'aborted'
    | 'unsettled'
    | 'busy'
    | 'store-conflict';
};

/**
 * Rejection of a pass. `message`, `code` and `details` are safe to record.
 * `cause` is the original error and may hold private data.
 */
export interface BatchError extends Error {
  readonly name: 'BatchError';
  readonly code:
    | 'batch-selection-failed'
    | 'batch-selection-invalid'
    | 'batch-store-failed'
    | 'batch-store-unsafe'
    | 'batch-store-corrupt';
  /** Counts so far. An item in progress is counted only as visited. */
  readonly details: BatchCounts;
}
