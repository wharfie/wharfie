import type {
  BatchProgress,
  BatchStore,
  ResumableBatchOptions,
} from './execution/batch/types.js';

export type {
  BatchCheckpoint,
  BatchCheckpointState,
  BatchCounts,
  BatchError,
  BatchItem,
  BatchItemContext,
  BatchLease,
  BatchProgress,
  BatchStore,
  BatchVerification,
  BatchVerificationContext,
  ResumableBatchOptions,
} from './execution/batch/types.js';

export type JsonPrimitive = null | boolean | number | string;
export type JsonValue = JsonPrimitive | readonly JsonValue[] | JsonObject;
export interface JsonObject {
  [key: string]: JsonValue;
}

/**
 * A stable public identifier. Values must match
 * /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/ and contain at most 63 ASCII bytes.
 */
export type LogicalId = string;

export interface InvokeActivityOptions<
  Input extends JsonValue = JsonValue,
  CallerMetadata extends JsonObject = JsonObject,
> {
  /** JSON input delivered to the named activity. */
  input?: Input;
  /** JSON metadata identifying the caller without becoming activity input. */
  callerMetadata?: CallerMetadata;
  /** Positive safe Unix epoch milliseconds at which the attempt must stop. */
  deadlineUnixMs?: number;
  /** Source application directory. Ignored inside a packaged SEA. */
  dir?: string;
}

/** Stable identity for one physical activity attempt. */
export interface ActivityInvocation {
  readonly revisionId: string;
  readonly activityId: LogicalId;
  readonly runId: string;
  readonly invocationId: string;
  readonly attemptId: string;
  readonly fencingToken: string;
  readonly deadlineUnixMs?: number;
}

/** Trusted caller information carried separately from activity input. */
export interface ActivityCaller<Metadata extends JsonObject = JsonObject> {
  readonly metadata: Readonly<Metadata>;
}

export type ActivityLogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error';

/** Structured activity logger. Log messages and fields must be JSON-safe. */
export interface ActivityLogger {
  log(level: ActivityLogLevel, message: string, fields?: JsonObject): void;
  trace(message: string, fields?: JsonObject): void;
  debug(message: string, fields?: JsonObject): void;
  info(message: string, fields?: JsonObject): void;
  warn(message: string, fields?: JsonObject): void;
  error(message: string, fields?: JsonObject): void;
}

/** The first durable effect exposed to application activities. */
export interface ApplicationStatePutIfAbsentEffectRequest<
  Value extends JsonValue = JsonValue,
> {
  readonly effectId: string;
  readonly capability: 'application-state';
  readonly operation: 'put-if-absent';
  readonly input: {
    readonly key: string;
    readonly value: Value;
  };
  readonly requestedReplayProperties: readonly ['idempotent', 'transactional'];
}

/** The exact logical result of an application-state put-if-absent effect. */
export interface ApplicationStatePutIfAbsentEffectResult {
  readonly inserted: boolean;
}

/** Host-mediated effects. A host without this capability rejects the request. */
export interface ActivityEffects {
  request<const Request extends ApplicationStatePutIfAbsentEffectRequest>(
    request: Request &
      StrictShape<Request, ApplicationStatePutIfAbsentEffectRequest>,
  ): Promise<ApplicationStatePutIfAbsentEffectResult>;
}

/** Host-supervised program, one at a time. Available on prepared POSIX workers. */
export interface ActivityHelpers {
  /** Run a trusted absolute executable with an explicit environment and return up to 512 KiB of UTF-8 stdout. */
  run(request: {
    readonly executable: string;
    readonly args: readonly string[];
    readonly env: Readonly<Record<string, string>>;
    readonly timeoutMs: number;
  }): Promise<string>;
  /**
   * Whether a helper declared in wharfie.inputs.json is installed and verified.
   * Present only in apps with declared helpers, where `executable` is a name.
   */
  available?(name: string): boolean;
}

/** Runtime values supplied to an Activity Protocol v1 Node handler. */
export interface ActivityRuntime<
  CallerMetadata extends JsonObject = JsonObject,
> {
  readonly invocation: ActivityInvocation;
  readonly caller: ActivityCaller<CallerMetadata>;
  readonly signal: AbortSignal;
  readonly logger: ActivityLogger;
  readonly effects: ActivityEffects;
  readonly helpers?: ActivityHelpers;
}

/** A named activity export: JSON input plus immutable invocation runtime. */
export type ActivityHandler<
  Input extends JsonValue = JsonValue,
  Result extends JsonValue = JsonValue,
  CallerMetadata extends JsonObject = JsonObject,
> = (
  input: Readonly<Input>,
  runtime: ActivityRuntime<CallerMetadata>,
) => Result | Promise<Result>;

export interface NodeEntrypoint {
  kind: 'node';
  path: string;
  export: string;
}

/** Map ordinary CLI arguments into input for one default durable workflow. */
export interface DurableCliDefinition {
  workflow: LogicalId;
  export: string;
}

export interface AppCliDefinition {
  entrypoint: NodeEntrypoint;
  durable?: DurableCliDefinition;
}

export interface ExternalPackage {
  /** Lowercase npm registry package name. */
  name: string;
  /** An exact published semantic version, never a range or tag. */
  version: string;
}

/** Opt in for every activity together. A read-only activity must never write external state. */
export type ActivityUncertaintyPolicy =
  | 'read-only'
  | { writerGroup: LogicalId };

export interface ActivityDefinition {
  entrypoint: NodeEntrypoint;
  uncertainty?: ActivityUncertaintyPolicy;
  /** Unique exact packages in ascending name order. */
  externalPackages?: readonly ExternalPackage[];
}

/** Pass the workflow run's immutable JSON input to an activity step. */
export interface WorkflowInputBinding {
  kind: 'workflow-input';
}

/** Pass one earlier step's persisted JSON output to an activity step. */
export interface WorkflowStepOutputBinding {
  kind: 'step-output';
  step: LogicalId;
}

/** Pass revision-bound literal JSON to an activity step. */
export interface WorkflowLiteralInputBinding {
  kind: 'literal';
  value: JsonValue;
}

export type WorkflowActivityInput =
  | WorkflowInputBinding
  | WorkflowStepOutputBinding
  | WorkflowLiteralInputBinding;

/** Invoke one declared activity with an explicit durable input binding. */
export interface WorkflowActivityStep {
  id: LogicalId;
  kind: 'activity';
  activity: LogicalId;
  input: WorkflowActivityInput;
  /** Attempt budget of 1 through 2⁵² whole milliseconds from durable start. */
  timeoutMs?: number;
}

/** Wait for a revision-bound duration measured from its persisted schedule. */
export interface WorkflowTimerStep {
  id: LogicalId;
  kind: 'timer';
  /** Integer milliseconds from 1 through 2⁵². */
  delayMs: number;
}

/** Wait for a durable signal whose public name is this stable step ID. */
export interface WorkflowSignalStep {
  id: LogicalId;
  kind: 'signal';
}

export type WorkflowStep =
  | WorkflowActivityStep
  | WorkflowTimerStep
  | WorkflowSignalStep;

/** A finite serial workflow; array order is its complete continuation graph. */
export interface WorkflowDefinition {
  steps: readonly [WorkflowStep, ...WorkflowStep[]];
}

/**
 * Start one named workflow from a canonical five-field cron expression.
 * Input and policies are immutable parts of the owning application revision.
 */
export interface WorkflowScheduleDefinition {
  cron: string;
  /** Pin a named IANA calendar. Omit for UTC. */
  timeZone?: string;
  /** With coalescing, count the first catch-up or start once per macOS GUI login. */
  runAtLogin?: true;
  workflow: LogicalId;
  input: JsonValue;
  missed: 'latest';
  /** Coalescing defers the latest due slot until the prior run settles. */
  overlap: 'allow' | 'coalesce';
}

interface AppTargetBase {
  /** Exact canonical semantic version in x.y.z form. */
  nodeVersion: string;
  architecture: 'arm64' | 'x64';
}

export type AppTarget =
  | (AppTargetBase & {
      platform: 'linux';
      libc: 'glibc';
    })
  | (AppTargetBase & {
      platform: 'darwin';
      libc?: never;
    });

export interface AppIdentity {
  id: LogicalId;
}

/** POST /hooks/<id> starts this workflow with the request body as JSON input. */
export interface WorkflowWebhookDefinition {
  workflow: LogicalId;
  /** Read the delivery key from this top-level field instead of Idempotency-Key. */
  deliveryIdField?: string;
}

/** A local MCP tool invokes one activity or admits one durable workflow. */
export type McpToolDefinition = {
  description: string;
  inputSchema: JsonObject & { type: 'object' };
} & (
  | { activity: LogicalId; workflow?: never }
  | { workflow: LogicalId; activity?: never }
);

export interface McpDefinition {
  tools: Readonly<Record<LogicalId, McpToolDefinition>>;
}

/** Whose completed runs report progress. Declare each source once. */
export type WorkloadDefinition = {
  /** Verified full coverage older than this is stale. Positive milliseconds. */
  maxAgeMs: number;
} & (
  | {
      /** Runs of this schedule, including run-now. The last step reports. */
      schedule: LogicalId;
    }
  | {
      /** Starts outside a schedule. The last step reports. */
      workflow: LogicalId;
    }
  | {
      /** Direct durable runs, never a workflow step. */
      activity: LogicalId;
    }
);

/** Status prints only these codes. Any code makes the report partial. */
export type WorkloadReasonCode =
  | 'access-denied'
  | 'batch-limit'
  | 'incomplete'
  | 'invalid-data'
  | 'rate-limited'
  | 'retry-pending'
  | 'time-budget'
  | 'unavailable';

export type WorkloadCounts = {
  completed: number;
  failed: number;
  /** Tried or seen, and left for a later run. */
  deferred: number;
  /** Known work this run never reached. */
  remaining: number;
};

export type WorkloadProgress = {
  /** Whole Unix milliseconds through which the source was verified. Null only when incomplete work verified nothing. */
  checkedThrough: number | null;
  /** Omitted counts are zero, but undefined throws. Any failed, deferred or remaining work is partial. */
  counts: Partial<WorkloadCounts> & { completed: number };
  /** Up to four distinct codes. */
  reasonCodes?: readonly WorkloadReasonCode[];
};

/** Return this member, or spread it into the reporting activity's result. */
export declare function workloadProgress(value: WorkloadProgress): {
  wharfieWorkloadProgress: {
    schemaVersion: 1;
    checkedThrough: number | null;
    counts: WorkloadCounts;
    reasonCodes: WorkloadReasonCode[];
  };
};

interface WharfieAppDefinitionBase {
  app: AppIdentity;
  cli: AppCliDefinition;
  targets?: readonly AppTarget[];
  activities?: Readonly<Record<LogicalId, ActivityDefinition>>;
  workflows?: Readonly<Record<LogicalId, WorkflowDefinition>>;
  schedules?: Readonly<Record<LogicalId, WorkflowScheduleDefinition>>;
  webhooks?: Readonly<Record<LogicalId, WorkflowWebhookDefinition>>;
  mcp?: McpDefinition;
  workloads?: Readonly<Record<LogicalId, WorkloadDefinition>>;
}

export type WharfieAppDefinition = WharfieAppDefinitionBase & {
  schemaVersion: 4;
};

/** One activity entrypoint in the compact source-authoring form. */
export interface AppActivityShorthand {
  uncertainty?: ActivityUncertaintyPolicy;
  /** Overrides the shared activity module for this activity. */
  path?: string;
  /** Defaults to the logical activity ID only when that ID is a JS export name. */
  export?: string;
  externalPackages?: readonly ExternalPackage[];
}

/**
 * Compact source-only application authoring. Logical durable identities remain
 * explicit; defineApp expands only mechanical v4 and Node entrypoint fields.
 */
export interface WharfieAppShorthand {
  id: LogicalId;
  /** Node module whose conventional `main` export implements the ordinary CLI. */
  main: string;
  /** Workflow handed ordinary arguments through conventional `toDurableInput`. */
  durable?: LogicalId;
  /** Shared Node module path for activities that omit their own path. */
  activityModule?: string;
  targets?: readonly AppTarget[];
  activities?: Readonly<Record<LogicalId, AppActivityShorthand>>;
  workflows?: Readonly<Record<LogicalId, WorkflowDefinition>>;
  schedules?: Readonly<Record<LogicalId, WorkflowScheduleDefinition>>;
  webhooks?: Readonly<Record<LogicalId, WorkflowWebhookDefinition>>;
  mcp?: McpDefinition;
  workloads?: Readonly<Record<LogicalId, WorkloadDefinition>>;
}

type ExpandedShorthandActivity<
  App extends WharfieAppShorthand,
  Id extends PropertyKey,
  Activity extends AppActivityShorthand,
> = {
  readonly entrypoint: {
    readonly kind: 'node';
    readonly path: Activity extends { readonly path: infer Path extends string }
      ? Path
      : App extends { readonly activityModule: infer Path extends string }
        ? Path
        : string;
    readonly export: Activity extends {
      readonly export: infer Export extends string;
    }
      ? Export
      : Id extends string
        ? Id
        : string;
  };
} & (Activity extends { readonly externalPackages: infer Packages }
  ? { readonly externalPackages: Packages }
  : unknown) &
  (Activity extends { readonly uncertainty: infer Uncertainty }
    ? { readonly uncertainty: Uncertainty }
    : unknown);

type ExpandedShorthandActivities<App extends WharfieAppShorthand> =
  App extends {
    readonly activities: infer Activities extends Readonly<
      Record<string, AppActivityShorthand>
    >;
  }
    ? {
        readonly activities: {
          readonly [Id in keyof Activities]: ExpandedShorthandActivity<
            App,
            Id,
            Activities[Id]
          >;
        };
      }
    : unknown;

type ShorthandDurableReferencesDeclaredWorkflow<Actual> = Actual extends {
  readonly durable: infer Durable;
}
  ? Actual extends { readonly workflows: infer Workflows }
    ? Durable extends keyof Workflows
      ? unknown
      : never
    : never
  : unknown;

type ShorthandActivityModuleRequiresActivities<Actual> = Actual extends {
  readonly activityModule: unknown;
}
  ? Actual extends { readonly activities: Readonly<Record<string, any>> }
    ? unknown
    : never
  : unknown;

type ShorthandActivitiesHaveValidPresentStrings<Actual> = Actual extends {
  readonly activities: infer Activities extends Readonly<Record<string, any>>;
}
  ? {
      [Id in keyof Activities]:
        | ('path' extends keyof Activities[Id]
            ? Activities[Id] extends { readonly path: string }
              ? never
              : Id
            : never)
        | ('export' extends keyof Activities[Id]
            ? Activities[Id] extends { readonly export: string }
              ? never
              : Id
            : never);
    }[keyof Activities] extends never
    ? unknown
    : never
  : unknown;

type ShorthandActivitiesHavePaths<Actual> = Actual extends {
  readonly activities: infer Activities extends Readonly<Record<string, any>>;
}
  ? Actual extends { readonly activityModule: string }
    ? unknown
    : {
          [Id in keyof Activities]: Activities[Id] extends {
            readonly path: string;
          }
            ? never
            : Id;
        }[keyof Activities] extends never
      ? unknown
      : never
  : unknown;

type ShorthandActivitiesHaveExports<Actual> = Actual extends {
  readonly activities: infer Activities extends Readonly<Record<string, any>>;
}
  ? {
      [Id in keyof Activities]: Id extends string
        ? Id extends `${string}-${string}`
          ? Activities[Id] extends { readonly export: string }
            ? never
            : Id
          : never
        : Id;
    }[keyof Activities] extends never
    ? unknown
    : never
  : unknown;

/** The exact explicit v4 source shape returned for compact authoring. */
export type ExpandedWharfieAppShorthand<App extends WharfieAppShorthand> = {
  readonly schemaVersion: 4;
  readonly app: { readonly id: App['id'] };
  readonly cli: {
    readonly entrypoint: {
      readonly kind: 'node';
      readonly path: App['main'];
      readonly export: 'main';
    };
  } & (App extends { readonly durable: infer Workflow extends string }
    ? {
        readonly durable: {
          readonly workflow: Workflow;
          readonly export: 'toDurableInput';
        };
      }
    : unknown);
} & (App extends { readonly targets: infer Targets }
  ? { readonly targets: Targets }
  : unknown) &
  ExpandedShorthandActivities<App> &
  (App extends { readonly workflows: infer Workflows }
    ? { readonly workflows: Workflows }
    : unknown) &
  (App extends { readonly schedules: infer Schedules }
    ? { readonly schedules: Schedules }
    : unknown) &
  (App extends { readonly webhooks: infer Webhooks }
    ? { readonly webhooks: Webhooks }
    : unknown) &
  (App extends { readonly mcp: infer Mcp } ? { readonly mcp: Mcp } : unknown) &
  (App extends { readonly workloads: infer Workloads }
    ? { readonly workloads: Workloads }
    : unknown);

type StrictShape<Actual, Shape> = Shape extends unknown
  ? Actual extends Shape
    ? Shape extends readonly (infer ShapeItem)[]
      ? Actual extends readonly (infer ActualItem)[]
        ? Actual & readonly StrictShape<ActualItem, ShapeItem>[]
        : never
      : Shape extends object
        ? Actual extends object
          ? Actual &
              Record<Exclude<keyof Actual, keyof Shape>, never> & {
                [Key in keyof Actual & keyof Shape]: StrictShape<
                  Actual[Key],
                  Shape[Key]
                >;
              }
          : never
        : Actual
    : never
  : never;

type NonEmptyWhenDeclared<
  Actual,
  Key extends PropertyKey,
> = Key extends keyof Actual
  ? keyof Actual[Key] extends never
    ? never
    : unknown
  : unknown;

type TriggerReferencesDeclaredWorkflow<
  Actual,
  Key extends 'schedules' | 'webhooks',
> =
  Actual extends Readonly<Record<Key, infer Triggers>>
    ? Actual extends { readonly workflows: infer Workflows }
      ? Triggers extends Readonly<Record<string, { readonly workflow: string }>>
        ? Exclude<
            Triggers[keyof Triggers]['workflow'],
            keyof Workflows
          > extends never
          ? unknown
          : never
        : never
      : never
    : unknown;

// Check for two required keys explicitly: optional `never` also accepts
// an explicit `undefined` without exactOptionalPropertyTypes.
type InvalidMcpTool<Tool, Activities, Workflows> = 0 extends 1 & Tool
  ? never
  : Tool extends { activity: unknown; workflow: unknown }
    ? Tool
    : Exclude<Tool, { activity: Activities } | { workflow: Workflows }>;

type McpReferencesDeclaredTargets<App> = NonEmptyWhenDeclared<App, 'mcp'> &
  (App extends { readonly mcp: { readonly tools: infer Tools } }
    ? keyof Tools extends never
      ? never
      : InvalidMcpTool<
            Tools[keyof Tools],
            App extends { readonly activities: infer A } ? keyof A : never,
            App extends { readonly workflows: infer W } ? keyof W : never
          > extends never
        ? unknown
        : never
    : unknown);

type DurableCliReferencesDeclaredWorkflow<Actual> = Actual extends {
  readonly cli: { readonly durable: infer Durable };
}
  ? Actual extends { readonly workflows: infer Workflows }
    ? Durable extends { readonly workflow: string }
      ? Durable['workflow'] extends keyof Workflows
        ? unknown
        : never
      : never
    : never
  : unknown;

type WorkloadTargets<App> = App extends { readonly workloads: infer Workloads }
  ? Workloads[keyof Workloads] extends
      | { schedule: App extends { schedules: infer S } ? keyof S : never }
      | { workflow: App extends { workflows: infer W } ? keyof W : never }
      | { activity: App extends { activities: infer A } ? keyof A : never }
    ? NonEmptyWhenDeclared<App, 'workloads'>
    : never
  : unknown;

export declare function defineApp<const App>(
  definition: App &
    WharfieAppDefinition &
    StrictShape<App, WharfieAppDefinition> &
    NonEmptyWhenDeclared<App, 'activities'> &
    NonEmptyWhenDeclared<App, 'workflows'> &
    NonEmptyWhenDeclared<App, 'schedules'> &
    NonEmptyWhenDeclared<App, 'webhooks'> &
    McpReferencesDeclaredTargets<App> &
    WorkloadTargets<App> &
    TriggerReferencesDeclaredWorkflow<App, 'webhooks'> &
    TriggerReferencesDeclaredWorkflow<App, 'schedules'> &
    DurableCliReferencesDeclaredWorkflow<App>,
): App;

export declare function defineApp<const App extends WharfieAppShorthand>(
  definition: App &
    StrictShape<App, WharfieAppShorthand> &
    NonEmptyWhenDeclared<App, 'activities'> &
    NonEmptyWhenDeclared<App, 'workflows'> &
    NonEmptyWhenDeclared<App, 'schedules'> &
    NonEmptyWhenDeclared<App, 'webhooks'> &
    McpReferencesDeclaredTargets<App> &
    WorkloadTargets<App> &
    TriggerReferencesDeclaredWorkflow<App, 'webhooks'> &
    TriggerReferencesDeclaredWorkflow<App, 'schedules'> &
    ShorthandDurableReferencesDeclaredWorkflow<App> &
    ShorthandActivityModuleRequiresActivities<App> &
    ShorthandActivitiesHaveValidPresentStrings<App> &
    ShorthandActivitiesHavePaths<App> &
    ShorthandActivitiesHaveExports<App>,
): ExpandedWharfieAppShorthand<App>;

export declare function invokeActivity<
  Result extends JsonValue = JsonValue,
  Input extends JsonValue = JsonValue,
  CallerMetadata extends JsonObject = JsonObject,
>(
  activityName: string,
  options?: InvokeActivityOptions<Input, CallerMetadata>,
): Promise<Result>;

/**
 * Run one bounded, serial pass over an application-owned queue and return
 * redacted counts. Cancellation is cooperative. Rejects with a BatchError when
 * selection or the store fails.
 */
export declare function runResumableBatch(
  options: ResumableBatchOptions,
): Promise<BatchProgress>;

/**
 * Keep batch checkpoints in private SQLite files inside an existing directory
 * that only its owner can access, on a local macOS or Linux filesystem.
 */
export declare function createFileBatchStore(directory: string): BatchStore;

declare const appApi: {
  defineApp: typeof defineApp;
  invokeActivity: typeof invokeActivity;
  runResumableBatch: typeof runResumableBatch;
  createFileBatchStore: typeof createFileBatchStore;
  workloadProgress: typeof workloadProgress;
};

export default appApi;
