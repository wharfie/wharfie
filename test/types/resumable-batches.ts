import app, {
  createFileBatchStore,
  runResumableBatch,
  type ActivityHandler,
  type BatchProgress,
  type BatchStore,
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
  verify: async ({ phase }) =>
    phase === 'initial' ? 'safe-to-run' : 'unknown',
  perform: ({ signal }) => signal.throwIfAborted(),
};

const advance: ActivityHandler<null, BatchProgress> = (_, { signal }) =>
  app.runResumableBatch({ ...options, signal });
void advance;

void runResumableBatch({
  ...options,
  // @ts-expect-error Only an explicit verification decision is accepted.
  verify: () => true,
});
// @ts-expect-error A durable store is required.
void runResumableBatch({ ...options, store: undefined });
