import app, {
  createFileBatchStore,
  runResumableBatch,
  type ActivityHandler,
  type BatchError,
  type BatchLease,
  type BatchProgress,
  type BatchStore,
  type JsonObject,
  type ResumableBatchOptions,
} from '@wharfie/wharfie/app';

const store: BatchStore = createFileBatchStore('/private/example');
const options: ResumableBatchOptions = {
  queue: 'export',
  store,
  maxItems: 10,
  totalBudgetMs: 1000,
  itemBudgetMs: 100,
  next: ({ after }) => (after === null ? { key: '1', workId: 'v1' } : null),
  perform: ({ signal }) => signal.throwIfAborted(),
};

// The result is a plain JSON activity result.
const advance: ActivityHandler<null, BatchProgress> = (_, { signal }) =>
  app.runResumableBatch({
    ...options,
    signal,
    verify: async ({ phase }) =>
      phase === 'initial' ? 'safe-to-run' : 'unknown',
  });
void advance;

void runResumableBatch(options).then((progress) => {
  const json: JsonObject = progress;
  const reason: 'busy' | 'unsettled' | string = progress.reason;
  const visited: number = progress.visited;
  // @ts-expect-error A result never identifies an item.
  void progress.key;
  return [json, reason, visited];
});

declare const error: BatchError;
const failedAfter: number = error.details.visited;
void failedAfter;
if (error.code === 'batch-store-corrupt') void error.message;
// @ts-expect-error Codes are a closed set.
if (error.code === 'batch-store-stale') void error.message;

void runResumableBatch({
  ...options,
  // @ts-expect-error Only an explicit answer is accepted.
  verify: () => true,
});
// @ts-expect-error A durable store is required.
void runResumableBatch({ ...options, store: undefined });
// @ts-expect-error A misspelled check must not be ignored.
void runResumableBatch({ ...options, verfy: () => 'unknown' });

const lease: BatchLease = {
  after: null,
  read: () => null,
  // @ts-expect-error A compare-and-set must say whether it was applied.
  compareAndSet: () => undefined,
  release: () => {},
};
void lease;
