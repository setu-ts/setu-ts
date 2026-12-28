/**
 * Kernel diagnostics contracts — the read-only DTOs an application exposes
 * through {@linkcode IApplication.diagnostics} when kernel diagnostics are
 * explicitly enabled, and the pull-only reader interface a consumer calls.
 *
 * These are projection contracts, not live-object handles: every field is a
 * bounded primitive chosen by the kernel at its own registration and execution
 * boundaries. A snapshot never carries a handler, schema, service instance,
 * plugin option, configuration value, or environment map, and reading one can
 * never resolve a lazy factory or invoke application code.
 *
 * The reader is pull-only by design: `snapshot()` and `read()` return
 * immutable, frozen data and can neither register a callback nor mutate
 * application state. Network authentication and transport belong to a separate
 * connector milestone; this contract is the in-process boundary both consume.
 *
 * @module
 */

import type { HttpMethod } from '../types.ts';

/**
 * Kinds of node the kernel projects into a {@linkcode DiagnosticsSnapshot}.
 *
 * @since 0.8.0
 */
export type DiagnosticsNodeKind = 'plugin' | 'capability' | 'route' | 'middleware';

/**
 * Kinds of declared or observed relationship between two snapshot nodes.
 *
 * `provides`/`requires`/`optional`/`consumes` are DECLARED edges read from a
 * plugin's own declaration; `owns` is an OBSERVED edge recorded when a plugin's
 * `register()` performed a registration. A declared edge never claims an
 * observed call.
 *
 * @since 0.8.0
 */
export type DiagnosticsEdgeKind = 'provides' | 'requires' | 'optional' | 'consumes' | 'owns';

/**
 * Coarse application state reported by {@linkcode DiagnosticsSnapshot.state}.
 *
 * `failed` reports a startup failure: it clears the retained topology and
 * event buffers and reports only this state, the failure code, and counters.
 * It persists until a new `start()` — the kernel-supported retry, typically
 * after a correction such as `unregister` — moves the state back to
 * `starting`; `closed` is
 * the only state no later call leaves.
 *
 * @since 0.8.0
 */
export type DiagnosticsSnapshotState =
  'created' | 'starting' | 'running' | 'failed' | 'stopping' | 'closed';

/**
 * Bounded failure code reported by {@linkcode DiagnosticsSnapshot.failureCode}.
 *
 * Startup and shutdown failures are described through these two codes rather
 * than raw exception messages or stacks, so the snapshot cannot disclose error
 * text.
 *
 * @since 0.8.0
 */
export type DiagnosticsFailureCode = 'startup-failed' | 'shutdown-failed';

/**
 * Kinds of execution event in a {@linkcode DiagnosticsBatch}.
 *
 * `lifecycle` covers application startup and shutdown boundaries; `request` is
 * the per-request operation and its hooks; `middleware` and `handler` are the
 * measured stages inside one request operation.
 *
 * @since 0.8.0
 */
export type DiagnosticsEventKind = 'lifecycle' | 'request' | 'middleware' | 'handler';

/**
 * Outcome of an observed operation.
 *
 * `short-circuit` records a middleware stage that produced a response without
 * calling `next()`; `downstream-skipped` records a stage that called `next()`
 * after the response had already ended, so downstream work was skipped.
 * Skipped stages that never executed emit no record at all.
 *
 * @since 0.8.0
 */
export type DiagnosticsEventOutcome = 'ok' | 'error' | 'short-circuit' | 'downstream-skipped';

/**
 * The measured kernel boundary an event labels. A fixed vocabulary, not an
 * arbitrary application string: each value names one instrumented boundary,
 * and the timing of an event is the timing of that boundary only — never of
 * downstream work the boundary caused.
 *
 * @since 0.8.0
 */
export type DiagnosticsEventStage =
  | 'resolve'
  | 'register'
  | 'register-hook'
  | 'init'
  | 'bootstrap'
  | 'listen'
  | 'stopping'
  | 'shutdown'
  | 'close'
  | 'request'
  | 'request-hook'
  | 'response-hook'
  | 'error-hook'
  | 'global'
  | 'route'
  | 'handler'
  | 'websocket-upgrade'
  | 'grpc-dispatch';

/**
 * One node of the application-composition projection.
 *
 * Fields are emitted only when they are meaningful for {@linkcode kind}: a
 * plugin node carries `label`/`version`; a capability node carries
 * `label`/`registered`; a route node carries `label`/`method`; a middleware
 * node carries `label`/`priority`/`position`. There are no arbitrary
 * properties: unknown information is explicitly unavailable rather than
 * improvised.
 *
 * `id` is an opaque, per-instance sequential identifier (`p1`, `c1`, `r1`,
 * `m1`) containing no names, tenant identifiers, or user input. `label` is
 * present only when the application explicitly allowlisted that exact
 * registration string — an omission decision, never a truncation.
 *
 * A capability node's `registered` describes whether a registration was
 * observed; it never claims readiness, health, or lazy-instantiation state.
 *
 * @since 0.8.0
 */
export interface DiagnosticsNode {
  /** Opaque per-instance sequential identifier (`p1`, `c1`, `r1`, `m1`). */
  readonly id: string;
  /** What kind of composition member this node projects. */
  readonly kind: DiagnosticsNodeKind;
  /** Exactly the allowlisted registration string, when approved; absent otherwise. */
  readonly label?: string;
  /** Plugin semver, present only when it passed the bounded semver grammar. */
  readonly version?: string;
  /** Route HTTP method, projected onto the supported verb vocabulary. */
  readonly method?: HttpMethod;
  /**
   * Global-middleware priority; execution positions use the stable priority
   * sort. Always finite: the kernel refuses any other priority.
   */
  readonly priority?: number;
  /** Execution position (1-based); distinct from registration order. */
  readonly position?: number;
  /** Capability nodes: whether a registration was observed. Never a readiness claim. */
  readonly registered?: boolean;
}

/**
 * One directed relationship between two snapshot nodes.
 *
 * @since 0.8.0
 */
export interface DiagnosticsEdge {
  /** Source node id. */
  readonly from: string;
  /** Target node id. */
  readonly to: string;
  /** Whether the relationship is declared by a plugin or observed at registration. */
  readonly kind: DiagnosticsEdgeKind;
}

/**
 * An immutable, bounded snapshot of application composition.
 *
 * The `nodes`/`edges` arrays are complete projections of collector-owned data
 * at read time; when topology or the serialized size exceeded the kernel's
 * fixed v1 limits, later entries are omitted and {@linkcode truncated} is set.
 * The exact UTF-8 byte length of the compact `JSON.stringify` of this object is
 * bounded by the kernel's snapshot budget, so a consumer can treat
 * `JSON.stringify(snapshot)` as a bounded response body.
 *
 * @since 0.8.0
 */
export interface DiagnosticsSnapshot {
  /** Contract version. */
  readonly version: 1;
  /** Process-instance UUID, assigned once the runtime is registered; `null` before that. */
  readonly instanceId: string | null;
  /** Coarse application state. */
  readonly state: DiagnosticsSnapshotState;
  /** Bounded failure code after a startup or shutdown failure; `null` otherwise. */
  readonly failureCode: DiagnosticsFailureCode | null;
  /** Composition nodes (plugins, capabilities, routes, middleware). */
  readonly nodes: readonly DiagnosticsNode[];
  /** Declared and observed relationships between nodes. */
  readonly edges: readonly DiagnosticsEdge[];
  /** `true` when topology or the snapshot budget caused entries to be omitted. */
  readonly truncated: boolean;
  /** Count of events dropped before entering the event buffer (saturated). */
  readonly droppedEvents: number;
}

/**
 * One execution observation.
 *
 * `sequence` is a dense per-instance counter shared by every event. Timing is
 * monotonic relative to runtime initialization: `atMs` is the inclusive start
 * offset and `durationMs` the inclusive elapsed time INCLUDING downstream
 * `next()` work — a consumer must not sum parent and child durations as
 * exclusive CPU time. Both are `null` for events recorded before the runtime
 * (and therefore the monotonic origin) existed; fabricated timings are never
 * emitted.
 *
 * `operationId` links the event to its operation and is allocated at entry, so
 * a child may reference a parent whose completion record appears later.
 * `parentOperationId` is `null` for an operation root (a lifecycle boundary or
 * the request operation itself).
 *
 * `statusCode`, `traceId`, and `spanId` are optional: a status is present only
 * on request/handler records that produced one, and trace identifiers are read
 * only from an already-resolved telemetry service and validated before being
 * carried — an absent, invalid, or throwing read is reported as absence.
 *
 * @since 0.8.0
 */
export interface DiagnosticsEvent {
  /** Dense per-instance sequence number; the cursor currency of {@linkcode IDiagnosticsSource.read}. */
  readonly sequence: number;
  /** Operation identifier allocated at entry (`op<N>`). */
  readonly operationId: string;
  /** Parent operation identifier, or `null` for an operation root. */
  readonly parentOperationId: string | null;
  /** What family of boundary produced the event. */
  readonly kind: DiagnosticsEventKind;
  /** The measured kernel boundary (fixed vocabulary). */
  readonly stage: DiagnosticsEventStage;
  /** Composition node the event is about, when one exists. */
  readonly nodeId: string | null;
  /** How the observed operation completed. */
  readonly outcome: DiagnosticsEventOutcome;
  /** Monotonic start offset in ms from runtime initialization; `null` before the runtime existed. */
  readonly atMs: number | null;
  /** Inclusive monotonic elapsed ms; `null` before the runtime existed. */
  readonly durationMs: number | null;
  /**
   * Response status, when the boundary produced one — recorded as the
   * application set it, so not necessarily a valid HTTP status, but always
   * finite: a non-finite status is omitted.
   */
  readonly statusCode?: number;
  /** Validated 32-character lowercase-hex trace id, when an active span reported one. */
  readonly traceId?: string;
  /** Validated 16-character lowercase-hex span id, when an active span reported one. */
  readonly spanId?: string;
}

/**
 * One page of the event ring, read non-destructively.
 *
 * `events` are frozen records in completion order. `next` is the last returned
 * sequence, or the requested cursor when nothing was returned; pass it as the
 * next `after` to continue polling. `lost` is the count of sequence numbers
 * between the requested cursor and the first returned record that can no
 * longer be read: records evicted from the bounded ring under load, and
 * records discarded when a start failed (a retried start continues the
 * numbering rather than reusing it). Reported rather than hidden.
 *
 * @since 0.8.0
 */
export interface DiagnosticsBatch {
  /** Contract version. */
  readonly version: 1;
  /** Process-instance UUID, or `null` before the runtime was registered. */
  readonly instanceId: string | null;
  /** Frozen events with sequence numbers greater than the requested cursor. */
  readonly events: readonly DiagnosticsEvent[];
  /** Last returned sequence, or the requested cursor when nothing was returned. */
  readonly next: number;
  /**
   * Unreadable sequence numbers between the requested cursor and the first
   * returned record — evicted under load, or discarded by a failed start.
   */
  readonly lost: number;
  /** `true` once the application has stopped and the ring will not receive further events. */
  readonly closed: boolean;
}

/**
 * Read-only diagnostics reader — the surface exposed through the optional
 * {@linkcode IApplication.diagnostics} member when the application was created
 * with diagnostics explicitly enabled.
 *
 * Pull-only by contract: neither method registers a callback, invokes
 * application code, resolves a service, or mutates state. Readers are
 * independent and non-destructive — one slow or stopped reader never steals
 * events from another. Returned data is deeply frozen; holding it cannot
 * observe later application activity.
 *
 * @example
 * ```typescript
 * const app = createApplication({ plugins, diagnostics: {} });
 * await app.start();
 * await app.inject({ method: 'GET', url: '/health' });
 * const snap = app.diagnostics!.snapshot();
 * const batch = app.diagnostics!.read(0, 128);
 * ```
 * @since 0.8.0
 */
export interface IDiagnosticsSource {
  /**
   * Returns the current composition snapshot. Repeated calls between
   * mutations return the same frozen, cached object; a mutation rebuilds it.
   *
   * @returns A deeply frozen {@linkcode DiagnosticsSnapshot}
   */
  snapshot(): DiagnosticsSnapshot;
  /**
   * Returns the next batch of execution events after `after`, oldest first.
   *
   * @param after - Sequence cursor; `0` starts at the oldest retained record
   * @param limit - Maximum events to return, 1–128 (default 128)
   * @returns A frozen {@linkcode DiagnosticsBatch}
   * @throws {RangeError} When `after` is not a non-negative safe integer, when
   * `limit` is not an integer from 1 to 128, or when `after` is beyond the
   * current sequence — with a fixed message that never echoes the value
   */
  read(after: number, limit?: number): DiagnosticsBatch;
}

/**
 * Coarse availability state of one inspector served by the diagnostics
 * connector.
 *
 * `unsupported` is a connector-side answer: the connector implements the
 * operation, but the owning application did not register the inspector's
 * source. `disabled` is the owning plugin's answer: the source is registered
 * but observation was not opted in. The two are distinct so a consumer can
 * tell "not present" from "present but off".
 *
 * @since 0.8.0
 */
export type DiagnosticsInspectorState =
  'unsupported' | 'disabled' | 'no-data' | 'ready' | 'stale' | 'collection-failed';

/**
 * Outcome of one observed health check, as projected by the health
 * diagnostics inspector.
 *
 * `reported` means the check settled within its deadline and the framework's
 * own status is carried. `timed-out` and `failed` are the framework's fixed
 * failure categories (deadline hit, indicator rejected) — the thrown value
 * and the indicator's `data` are never projected. `never-observed` is an
 * approved alias for which no check has settled yet.
 *
 * @since 0.8.0
 */
export type HealthObservationState = 'reported' | 'timed-out' | 'failed' | 'never-observed';

/**
 * One minimized health observation: the latest outcome for one approved
 * indicator alias.
 *
 * `indicatorAlias` is the display alias the application explicitly
 * allowlisted for the indicator's registered name — never the name itself.
 * `status` is present only when {@linkcode state} is `reported`. `latencyMs`
 * and `ageMs` are monotonic measurements on the runtime clock: `latencyMs`
 * is how long the check took, `ageMs` the elapsed time since the observation
 * was captured, and both are `null` exactly when the alias was never
 * observed. No absolute time, no error text, and no indicator `data` is
 * admitted; a status outside `up`/`degraded`/`down` is never carried — such
 * a check is projected as `failed`.
 *
 * @since 0.8.0
 */
export interface HealthDiagnosticsObservation {
  /** The approved display alias for the indicator. */
  readonly indicatorAlias: string;
  /** The framework's own health status, present only when reported. */
  readonly status?: 'up' | 'degraded' | 'down';
  /** How the observed check completed. */
  readonly state: HealthObservationState;
  /** Monotonic elapsed ms of the check; `null` when never observed. */
  readonly latencyMs: number | null;
  /** Monotonic ms since capture; `null` when never observed. */
  readonly ageMs: number | null;
  /** Whether the observation came from a normal check or a scheduled one. */
  readonly origin: 'application' | 'scheduled';
}

/**
 * An immutable, minimized snapshot of health observations.
 *
 * The snapshot contains only {@linkcode version}, {@linkcode instanceId},
 * {@linkcode state}, {@linkcode observations}, {@linkcode truncated}, and
 * {@linkcode droppedObservations}. `observations` is a complete projection of
 * the collector's retained latest-per-alias records at read time; when the
 * serialized size would exceed the fixed 256 KiB snapshot budget, later
 * entries are omitted and {@linkcode truncated} is set. The exact UTF-8 byte length of
 * the compact `JSON.stringify` of this object is bounded by the connector's
 * response budget.
 *
 * @since 0.8.0
 */
export interface HealthDiagnosticsSnapshot {
  /** Contract version. */
  readonly version: 1;
  /** The instance UUID the snapshot was read for; must equal the caller's. */
  readonly instanceId: string;
  /** Coarse inspector availability state. */
  readonly state: DiagnosticsInspectorState;
  /** Latest-per-alias observations, in stable alias order. */
  readonly observations: readonly HealthDiagnosticsObservation[];
  /** `true` when the bound caused entries to be omitted. */
  readonly truncated: boolean;
  /** Count of observations dropped before entering the retained set. */
  readonly droppedObservations: number;
}

/**
 * Read-only health diagnostics source — the surface the HealthPlugin
 * registers under {@linkcode CAPABILITIES.HEALTH_DIAGNOSTICS} and the
 * DiagnosticsPlugin consumes to serve `GET /v1/health`.
 *
 * Synchronous by contract: `snapshot(instanceId)` returns an already-built
 * frozen DTO and never invokes an application indicator, resolves a lazy
 * factory, or mutates state. The connector validates the returned DTO and
 * applies the wire bounds; a source that throws is reported as a
 * value-free `collection-failed` snapshot, never as a fault that changes the
 * application's readiness.
 *
 * @example
 * ```typescript
 * const source = ctx.services.get<IHealthDiagnosticsSource>(
 *   CAPABILITIES.HEALTH_DIAGNOSTICS,
 * );
 * const snapshot = source.snapshot(instanceId);
 * ```
 * @since 0.8.0
 */
export interface IHealthDiagnosticsSource {
  /**
   * Returns the current minimized health snapshot for the given instance.
   *
   * @param instanceId - The non-empty instance UUID to bind the snapshot to
   * @returns A deeply frozen {@linkcode HealthDiagnosticsSnapshot} whose
   * `instanceId` exactly equals the argument
   * @throws {RangeError} When `instanceId` is not a non-empty string — with a
   * fixed message that never echoes the value
   */
  snapshot(instanceId: string): HealthDiagnosticsSnapshot;
}

/**
 * Where a configuration key's final value was observed to come from.
 *
 * `environment` and `file` are the two sources the loader itself reads; each
 * value names its producer. `unknown` has exactly two producers: an opaque
 * injected `IConfig` instance, whose internals no observation can reach, and
 * a key present in the post-schema snapshot for which no environment or file
 * source was observed — it appeared only after schema parsing. `unknown`
 * never claims a mechanism, only the absence of an observed source.
 *
 * @since 0.8.0
 */
export type ConfigProvenanceOrigin = 'environment' | 'file' | 'unknown';

/**
 * The schema effect observed for one approved key, derived only from
 * input/output property PRESENCE around the schema parse.
 *
 * `validated` means the key was present in the loaded input and in the
 * parsed output. `introduced` means it was absent from the input and present
 * in the output — a schema default and a transform deriving the key from
 * other inputs produce the identical presence pattern, so `introduced`
 * reports the appearance and NOT its cause. `removed` means present in the
 * input and absent from the output. `not-configured` means no validation
 * schema was configured. `unknown` means no observation can establish any
 * effect — the opaque injected instance. Naming a mechanism the observation
 * cannot establish (for example `defaulted`) would misstate the source for
 * every transform-derived key, so the vocabulary stays at what presence can
 * prove.
 *
 * @since 0.8.0
 */
export type ConfigSchemaEffect =
  'not-configured' | 'validated' | 'introduced' | 'removed' | 'unknown';

/**
 * One minimized provenance record for one approved configuration key alias.
 *
 * Every string is an application-approved display alias — never a raw key
 * name, never a file path, and never a value. `origin` names the producer of
 * the final value; `sourceAlias` is present only when the origin is `file`
 * AND the configured file path was explicitly approved. `expanded` reports
 * that the key's already-loaded raw string contained the `${NAME}` expansion
 * grammar; `referenceAliases` carries the approved aliases of the keys it
 * referenced (references with unapproved endpoints are omitted, never
 * named). `overriddenSourceAliases` carries the approved aliases of the
 * sources this key's value displaced, in displacement order. No field ever
 * carries a value, a value hash, a value length, or an absolute path.
 *
 * @since 0.8.0
 */
export interface ConfigProvenanceEntry {
  /** The approved display alias for the configuration key. */
  readonly keyAlias: string;
  /** Where the final value was observed to come from. */
  readonly origin: ConfigProvenanceOrigin;
  /** The approved source alias for a `file` origin; absent otherwise. */
  readonly sourceAlias?: string;
  /** Approved aliases of the sources this value displaced, in displacement order. */
  readonly overriddenSourceAliases: readonly string[];
  /** Whether the key's loaded raw string contained the `${NAME}` grammar. */
  readonly expanded: boolean;
  /** Approved aliases of the keys this key's expansion referenced. */
  readonly referenceAliases: readonly string[];
  /** The schema effect observed for this key. */
  readonly schemaEffect: ConfigSchemaEffect;
}

/**
 * An immutable, minimized snapshot of configuration provenance.
 *
 * The snapshot contains only {@linkcode version}, {@linkcode instanceId},
 * {@linkcode state}, {@linkcode entries}, {@linkcode truncated}, and
 * {@linkcode droppedEntries}. `entries` is the projection of the approved
 * keys in stable declaration order; when the serialized size would exceed
 * the fixed 256 KiB snapshot budget, later entries are omitted and
 * {@linkcode truncated} is set. `droppedEntries` counts entries omitted by
 * that budget — unapproved keys are never observed at all, so no counter
 * discloses how many exist. The exact UTF-8 byte length of the compact
 * `JSON.stringify` of this object is bounded by the connector's response
 * budget.
 *
 * @since 0.8.0
 */
export interface ConfigDiagnosticsSnapshot {
  /** Contract version. */
  readonly version: 1;
  /** The instance UUID the snapshot was read for; must equal the caller's. */
  readonly instanceId: string;
  /** Coarse inspector availability state. */
  readonly state: DiagnosticsInspectorState;
  /** Latest provenance for the approved keys, in stable declaration order. */
  readonly entries: readonly ConfigProvenanceEntry[];
  /** `true` when the size budget caused entries to be omitted. */
  readonly truncated: boolean;
  /** Count of entries omitted by the size budget. */
  readonly droppedEntries: number;
}

/**
 * Read-only configuration provenance source — the surface the ConfigPlugin
 * registers under {@linkcode CAPABILITIES.CONFIG_DIAGNOSTICS} and the
 * DiagnosticsPlugin consumes to serve `GET /v1/config`.
 *
 * Synchronous by contract: `snapshot(instanceId)` returns an already-built
 * frozen DTO and performs no environment, filesystem, schema, or lazy-service
 * operation, adds no read to the underlying `IConfig`, and never enumerates
 * it. A source that throws is reported by the connector as a value-free
 * `collection-failed` snapshot, never as a fault that changes application
 * behavior.
 *
 * @example
 * ```typescript
 * const source = ctx.services.get<IConfigDiagnosticsSource>(
 *   CAPABILITIES.CONFIG_DIAGNOSTICS,
 * );
 * const snapshot = source.snapshot(instanceId);
 * ```
 * @since 0.8.0
 */
export interface IConfigDiagnosticsSource {
  /**
   * Returns the current minimized provenance snapshot for the given instance.
   *
   * @param instanceId - The non-empty instance UUID to bind the snapshot to
   * @returns A deeply frozen {@linkcode ConfigDiagnosticsSnapshot} whose
   * `instanceId` exactly equals the argument
   * @throws {RangeError} When `instanceId` is not a non-empty string — with a
   * fixed message that never echoes the value
   */
  snapshot(instanceId: string): ConfigDiagnosticsSnapshot;
}

/**
 * How the dispatched work for one queue attempt completed (M98f).
 *
 * `completed` means the dispatched chain — every configured ingress behaviour
 * and the processor — returned normally, including a behaviour that
 * short-circuited without calling `next()`. `retryable-error` means it threw
 * while attempts remained, and `terminal-error` means it threw on the final
 * attempt. The thrown value itself is never projected.
 *
 * An outcome is NOT proof that the job was durably settled: see
 * {@linkcode QueueSettlementState}.
 *
 * @since 0.8.0
 */
export type QueueProcessorOutcome = 'completed' | 'retryable-error' | 'terminal-error';

/**
 * What the queue framework observed about settling one attempt (M98f),
 * reported only AFTER the adapter's settlement call returned.
 *
 * `acknowledged`, `requeued` and `dead-lettered` mean the matching settlement
 * call completed against an adapter that confirms its settlement calls.
 * `failed` means the settlement call rejected. `unknown` means the call
 * completed but the adapter cannot confirm the backend applied it — RabbitMQ's
 * channel operations are unconfirmed, and an SQS delete with a receipt that
 * went stale on the server can succeed without deleting. Stale local SQS
 * claims and failed dead-letter sends reject and report `failed`.
 * `discarded` means the adapter intentionally deleted an exhausted job because
 * its dead-letter target was explicitly disabled. It records the adapter's
 * decision to drop the job, even on a non-confirming adapter; it does not
 * claim that the backend applied a settlement.
 *
 * @since 0.8.0
 */
export type QueueSettlementState =
  'acknowledged' | 'requeued' | 'dead-lettered' | 'discarded' | 'failed' | 'unknown';

/**
 * What a queue depth observation counts (M98f).
 *
 * `process-local` counts only this process's in-memory queue; `shared-backend`
 * counts a backend other replicas share. Shared-backend depths from several
 * sources or replicas describe the SAME inventory and must never be summed.
 *
 * @since 0.8.0
 */
export type QueueDepthScope = 'process-local' | 'shared-backend';

/**
 * Whether the depth cycle that produced an observation read every approved
 * queue of its source (M98f). `partial` means at least one approved queue of
 * that cycle was left unread — failed, timed out, or skipped because its
 * previous read had not settled — so the observation must not be combined with
 * its siblings as a whole-source total.
 *
 * @since 0.8.0
 */
export type QueueDepthCycleCoverage = 'complete' | 'partial';

/**
 * A queue source's depth-collection coverage (M98f).
 *
 * `disabled` — the application configured no depth collection. `unavailable`
 * — the adapter cannot count (RabbitMQ, SQS, or an injected client without the
 * required primitive); it is never reported as zero. `pending` — collection is
 * configured but no cycle has completed. `complete` / `partial` — the latest
 * completed cycle read every approved queue, or left at least one unread.
 *
 * @since 0.8.0
 */
export type QueueDepthCoverage = 'disabled' | 'unavailable' | 'pending' | 'complete' | 'partial';

/**
 * The fixed failure category a queue source reports about its latest depth
 * cycle (M98f): `none`, `depth-read-failed` (at least one count call rejected
 * or answered an invalid shape), or `depth-read-timed-out` (at least one did
 * not settle within its reporting deadline). A failure is never described by
 * error text.
 *
 * @since 0.8.0
 */
export type QueueSourceFailure = 'none' | 'depth-read-failed' | 'depth-read-timed-out';

/**
 * The fixed failure category a {@linkcode QueueDiagnosticsSourceStatus}
 * carries: a source's own {@linkcode QueueSourceFailure}, or the connector's
 * `source-read-failed` when reading the source threw or answered a shape the
 * connector could not validate.
 *
 * @since 0.8.0
 */
export type QueueDiagnosticsFailure = QueueSourceFailure | 'source-read-failed';

/**
 * A queue source's own inspector state (M98f): `disabled` when the queue plugin
 * was not configured for observation, `no-data` when it is configured but has
 * neither observed an attempt nor completed a depth read, `ready` otherwise.
 *
 * @since 0.8.0
 */
export type QueueSourceState = 'disabled' | 'no-data' | 'ready';

/**
 * One observed queue attempt as a queue source retains it (M98f).
 *
 * `sequence` is the source-local, dense cursor currency of
 * {@linkcode IQueueDiagnosticsSource.read}. `queueAlias` is the display alias
 * the application approved for the job name — never the name itself — and
 * `jobAlias` a session-local `j<N>` alias for the raw job identifier, which
 * never leaves the collector. `durationMs` is the monotonic elapsed time from
 * dispatch until the settlement call returned; `ageMs` the monotonic elapsed
 * time since then. No payload, header, claim token, attempt limit or thrown
 * value is admitted.
 *
 * @since 0.8.0
 */
export interface QueueSourceAttemptObservation {
  /** Dense, source-local sequence number. */
  readonly sequence: number;
  /** The approved display alias for the job name. */
  readonly queueAlias: string;
  /** Session-local `j<N>` alias for the raw job identifier. */
  readonly jobAlias: string;
  /** The 1-based attempt number of this delivery. */
  readonly attempt: number;
  /** Monotonic ms from dispatch until the settlement call returned. */
  readonly durationMs: number;
  /** How the dispatched work completed. */
  readonly outcome: QueueProcessorOutcome;
  /** What was observed about settling the attempt. */
  readonly settlement: QueueSettlementState;
  /** Monotonic ms since the attempt settled. */
  readonly ageMs: number;
}

/**
 * The latest depth of one approved queue, as a queue source retains it
 * (M98f). Counts are non-negative integers read by an explicitly scheduled
 * count cycle — never by a diagnostic read.
 *
 * @since 0.8.0
 */
export interface QueueSourceDepthObservation {
  /** The approved display alias for the job name. */
  readonly queueAlias: string;
  /** Jobs available to be reserved now or later. */
  readonly ready: number;
  /** Jobs reserved and being processed. */
  readonly processing: number;
  /** Jobs that exhausted their attempts and were dead-lettered. */
  readonly dead: number;
  /** What the counts cover. */
  readonly scope: QueueDepthScope;
  /** Whether the producing cycle read every approved queue of the source. */
  readonly coverage: QueueDepthCycleCoverage;
  /** Monotonic ms since the counts were captured. */
  readonly ageMs: number;
}

/**
 * One page of a single queue source (M98f), read non-destructively.
 *
 * `after`/`next`/`lost` follow the M98a cursor contract of
 * {@linkcode DiagnosticsBatch} exactly: `after` is exclusive, a cursor older
 * than the oldest retained attempt returns the oldest retained attempts with
 * the skipped sequences reported in `lost`, and `next` is the last returned
 * sequence — or the requested cursor when nothing was returned. `depths` is a
 * latest-only view, not a history. `droppedAttempts` counts attempts
 * dropped from observation — the in-flight bound was reached, the persisted
 * attempt number was malformed, or the runner failed before reporting a
 * settlement — and `evictedJobAliases` the
 * job aliases evicted from the bounded alias map (a later retry of an evicted
 * job receives a new alias); both saturate.
 *
 * @since 0.8.0
 */
export interface QueueDiagnosticsSourceBatch {
  /** Contract version. */
  readonly version: 1;
  /** The source's own inspector state. */
  readonly state: QueueSourceState;
  /** The configured display alias for this queue plugin instance; absent when disabled. */
  readonly instanceAlias?: string;
  /** Depth-collection coverage. */
  readonly depthCoverage: QueueDepthCoverage;
  /** Fixed failure category of the latest depth cycle. */
  readonly failure: QueueSourceFailure;
  /** Frozen attempts with sequence numbers greater than the requested cursor. */
  readonly attempts: readonly QueueSourceAttemptObservation[];
  /** Latest-only depth observations, in approved-queue order. */
  readonly depths: readonly QueueSourceDepthObservation[];
  /** Last returned sequence, or the requested cursor when nothing was returned. */
  readonly next: number;
  /** Evicted sequence numbers between the requested cursor and the first returned attempt. */
  readonly lost: number;
  /** `true` once the queue plugin has closed and the source retains nothing. */
  readonly closed: boolean;
  /**
   * Attempts dropped from observation (saturating): the in-flight bound was
   * reached, the persisted attempt number was not a positive safe integer, or
   * the runner failed before reporting a settlement.
   */
  readonly droppedAttempts: number;
  /** Job aliases evicted from the bounded alias map (saturating). */
  readonly evictedJobAliases: number;
}

/**
 * Read-only queue diagnostics source — the surface every QueuePlugin
 * instance registers under {@linkcode CAPABILITIES.QUEUE_DIAGNOSTICS} as a
 * MULTI provider, so named queue instances stay independently observable.
 * The DiagnosticsPlugin consumes every registered source to serve
 * `GET /v1/queues`.
 *
 * Synchronous by contract: `read` returns already-captured, frozen data and
 * never reserves, acknowledges, retries, dead-letters, enumerates or counts a
 * job. A source whose queue plugin was not configured for observation answers
 * `disabled`.
 *
 * @example
 * ```typescript
 * const sources = ctx.services.getAll<IQueueDiagnosticsSource>(
 *   CAPABILITIES.QUEUE_DIAGNOSTICS,
 * );
 * const batch = sources[0].read(0, 128);
 * ```
 * @since 0.8.0
 */
export interface IQueueDiagnosticsSource {
  /**
   * Returns the source's attempts after `after`, oldest first, plus its
   * latest depth observations.
   *
   * @param after - Source-local sequence cursor; `0` starts at the oldest retained attempt
   * @param limit - Maximum attempts to return, 1–128 (default 128)
   * @returns A deeply frozen {@linkcode QueueDiagnosticsSourceBatch}
   * @throws {RangeError} When `after` is not a non-negative safe integer, when
   * `limit` is not an integer from 1 to 128, or when `after` is beyond the
   * source's current sequence — with a fixed message that never echoes the
   * value
   */
  read(after: number, limit?: number): QueueDiagnosticsSourceBatch;
}

/**
 * The status of one queue source as the diagnostics connector reports it
 * (M98f).
 *
 * `sourceId` is a connector-assigned opaque `q<N>` identifier in registration
 * order — never a plugin name or capability token. `state` is the source's own
 * state, or `collection-failed` when the connector could not read it. `lost`
 * accumulates (saturating) the attempts that source's OWN bounded ring evicted
 * before the connector drained them — a busy queue outrunning the poller —
 * which the batch-level `lost` of {@linkcode QueueDiagnosticsBatch} never
 * includes.
 *
 * @since 0.8.0
 */
export interface QueueDiagnosticsSourceStatus {
  /** Connector-assigned opaque `q<N>` source identifier. */
  readonly sourceId: string;
  /** The source's state, or `collection-failed` when it could not be read. */
  readonly state: QueueSourceState | 'collection-failed';
  /** The configured display alias for the queue plugin instance, when enabled. */
  readonly instanceAlias?: string;
  /** Depth-collection coverage. */
  readonly depthCoverage: QueueDepthCoverage;
  /** Fixed failure category. */
  readonly failure: QueueDiagnosticsFailure;
  /** Attempts this source's own ring evicted before they were drained (saturating). */
  readonly lost: number;
  /**
   * Attempts dropped from observation (saturating): the in-flight bound was
   * reached, the persisted attempt number was not a positive safe integer, or
   * the runner failed before reporting a settlement.
   */
  readonly droppedAttempts: number;
  /** Job aliases evicted from the bounded alias map (saturating). */
  readonly evictedJobAliases: number;
}

/**
 * One observed queue attempt as the diagnostics connector serves it (M98f).
 * `sequence` is the connector's merge sequence — the cursor currency of the
 * queue read — assigned in source registration order as sources are drained,
 * so it orders drains rather than wall-clock completion across sources.
 *
 * @since 0.8.0
 */
export interface QueueAttemptObservation {
  /** Dense connector merge sequence number. */
  readonly sequence: number;
  /** The `q<N>` identifier of the source that observed the attempt. */
  readonly sourceId: string;
  /** The configured display alias for the queue plugin instance. */
  readonly instanceAlias: string;
  /** The approved display alias for the job name. */
  readonly queueAlias: string;
  /** Session-local `j<N>` job alias, unique within its source. */
  readonly jobAlias: string;
  /** The 1-based attempt number of this delivery. */
  readonly attempt: number;
  /** Monotonic ms from dispatch until the settlement call returned. */
  readonly durationMs: number;
  /** How the dispatched work completed. */
  readonly outcome: QueueProcessorOutcome;
  /** What was observed about settling the attempt. */
  readonly settlement: QueueSettlementState;
  /** Monotonic ms since the attempt settled. */
  readonly ageMs: number;
}

/**
 * The latest depth of one approved queue as the diagnostics connector serves
 * it (M98f).
 *
 * @since 0.8.0
 */
export interface QueueDepthObservation {
  /** The `q<N>` identifier of the source that counted the queue. */
  readonly sourceId: string;
  /** The configured display alias for the queue plugin instance. */
  readonly instanceAlias: string;
  /** The approved display alias for the job name. */
  readonly queueAlias: string;
  /** Jobs available to be reserved now or later. */
  readonly ready: number;
  /** Jobs reserved and being processed. */
  readonly processing: number;
  /** Jobs that exhausted their attempts and were dead-lettered. */
  readonly dead: number;
  /** What the counts cover; `shared-backend` counts are never summed across sources. */
  readonly scope: QueueDepthScope;
  /** Whether the producing cycle read every approved queue of the source. */
  readonly coverage: QueueDepthCycleCoverage;
  /** Monotonic ms since the counts were captured. */
  readonly ageMs: number;
}

/**
 * One page of queue observations across every registered queue source
 * (M98f), as the diagnostics connector serves `GET /v1/queues`.
 *
 * `state` is `unsupported` when no queue source is registered (or the client
 * negotiated no queue inspector), otherwise `ready` — per-source states are in
 * `sources`. `after`/`next`/`lost` follow the M98a cursor contract over the
 * connector's merge ring; `lost` counts only MERGE-ring eviction, while each
 * source's own eviction is reported in its status. `truncatedSources` counts
 * registered sources beyond the fixed 16-source bound that are never read, and
 * `truncatedDepths` the depth observations omitted to keep the frame within its
 * fixed 256 KiB budget. With those four counters a consumer can always say what
 * it did not see.
 *
 * @since 0.8.0
 */
export interface QueueDiagnosticsBatch {
  /** Contract version. */
  readonly version: 1;
  /** The instance UUID the batch was read for. */
  readonly instanceId: string;
  /** `unsupported` when no queue source is registered; `ready` otherwise. */
  readonly state: 'unsupported' | 'ready';
  /** One status per retained source, in registration order. */
  readonly sources: readonly QueueDiagnosticsSourceStatus[];
  /** Attempts with merge sequence numbers greater than the requested cursor. */
  readonly events: readonly QueueAttemptObservation[];
  /** Latest-only depth observations across the retained sources. */
  readonly depths: readonly QueueDepthObservation[];
  /** Last returned merge sequence, or the requested cursor when nothing was returned. */
  readonly next: number;
  /** Merge-ring sequences evicted between the requested cursor and the first returned event. */
  readonly lost: number;
  /** Registered sources beyond the 16-source bound, never read. */
  readonly truncatedSources: number;
  /** Depth observations omitted to fit the frame budget. */
  readonly truncatedDepths: number;
}

/**
 * Availability of the tracing-diagnostics inspector (M98g), from the
 * TelemetryPlugin's own source.
 *
 * `disabled` — the TelemetryPlugin is registered but the application did not
 * pass the `diagnostics` option: no span processor or ring exists. This is
 * the owning plugin's answer, distinct from `unsupported`.
 * `unsupported` — observation cannot capture completed spans at all: the
 * application supplied a custom `tracerProviderFactory` (the plugin cannot
 * read a custom host's spans) or the plugin is in noop/no-exporter mode
 * (there is no provider to observe). {@linkcode TraceDiagnosticsBatch.coverage}
 * names which.
 * `no-data` — observation is active and nothing has been retained yet.
 * `ready` — observation is active and at least one span has been retained.
 * `collection-failed` is a CONNECTOR-side answer only (the registered source
 * threw or answered a shape that failed validation); a source never reports
 * it about itself.
 *
 * @since 0.8.0
 */
export type TraceSourceState =
  'disabled' | 'unsupported' | 'no-data' | 'ready' | 'collection-failed';

/**
 * What completed-span population the tracing stack makes observable (M98g).
 *
 * `completed-sampled-spans` — the built-in OTel provider is in use, so every
 * SAMPLED span that finishes reaches the diagnostic span processor. Unsampled
 * spans are absent because the sampler decides before any processor runs.
 * `custom-provider` — the application supplied `tracerProviderFactory`; a
 * custom host exposes start/activate/shutdown only and no completed-span
 * feed, so nothing is captured and nothing is fabricated.
 * `noop-no-provider` — no exporter is configured, so there is no provider to
 * observe.
 * `unknown` — the responder cannot describe the tracing stack: the connector
 * answering with no TelemetryPlugin registered at all, or a client answering
 * locally before any server exchange. Availability is reported, never
 * improvised.
 *
 * @since 0.8.0
 */
export type TraceCoverage =
  'completed-sampled-spans' | 'custom-provider' | 'noop-no-provider' | 'unknown';

/**
 * The auto-instrumentation families whose spans the trace observations can
 * include: `http`, `fetch`, `ioredis`, `redis`, `amqplib`, and `kafkajs` (M98g).
 *
 * The vocabulary mirrors the telemetry plugin's own instrumentation kinds,
 * restated here because this is the protocol's wire vocabulary and `common`
 * is the only channel between the two packages. A kind is listed only when
 * its registry outcome reported it ENABLED — the Node-only auto
 * instrumentations no-op elsewhere, so absence on Deno means the
 * observations are limited to spans created through the framework telemetry
 * service (including the queue and messaging trace hops).
 *
 * @since 0.8.0
 */
export type TraceInstrumentationKind =
  'http' | 'fetch' | 'ioredis' | 'redis' | 'amqplib' | 'kafkajs' | 'pg' | 'mysql2' | 'mongodb';

/**
 * The configured sampler as the batch reports it (M98g).
 *
 * `kind` is `'always-on'` when the provider samples every trace, and
 * `'traceidratio'` with the configured `ratio` when ratio sampling is set —
 * matching what the built-in provider actually constructs. `unknown` marks
 * the modes where no sampler applies (no provider, custom host, or no
 * telemetry plugin at all).
 *
 * @since 0.8.0
 */
export interface TraceSamplerDescription {
  /** Which sampler the provider was built with, or `unknown`. */
  readonly kind: 'always-on' | 'traceidratio' | 'unknown';
  /** The configured ratio, present exactly when `kind` is `'traceidratio'`. */
  readonly ratio?: number;
}

/**
 * One approved trace/span identifier relationship carried as a link (M98g).
 * Both identifiers are validated W3C lowercase-hex and never all-zero; a
 * link is an identifier relationship only, never a fabricated causal edge.
 *
 * @since 0.8.0
 */
export interface TraceLinkRelationship {
  /** 32-character lowercase-hex trace id of the linked span. */
  readonly traceId: string;
  /** 16-character lowercase-hex span id of the linked span. */
  readonly spanId: string;
}

/**
 * How a retained span completed (M98g) — the fixed minimization of the OTel
 * span status code. The status MESSAGE is never carried.
 *
 * @since 0.8.0
 */
export type TraceOutcome = 'ok' | 'error' | 'unset';

/**
 * What the source knows about a retained span's parent (M98g).
 *
 * `observed` — the parent span was itself retained by this collector in the
 * same process, so the relationship is locally evidenced.
 * `remote-or-unobserved` — a valid parent span context was carried, but the
 * parent span is not retained here: a remote parent (propagated
 * `traceparent`), an unsampled parent, or one already evicted from the ring.
 * `root` — the span carried no parent context.
 * `unknown` — a parent context was present but its span id was not a valid
 * W3C identifier, so nothing can be said.
 *
 * Visibility is decided when the CHILD completes. A child usually completes
 * before its parent (a request span outlives the enqueue it performs), so a
 * local parent that has not yet ended reports `remote-or-unobserved`, while a
 * parent that ended first — an enqueue before its job is processed — reports
 * `observed`. Join on `parentSpanId` across a batch, not on this value.
 *
 * A parent is an IDENTIFIER relationship only: no edge is fabricated when
 * the referenced span is absent, and capture order is arrival order at this
 * process — never global start order.
 *
 * @since 0.8.0
 */
export type TraceParentVisibility = 'observed' | 'remote-or-unobserved' | 'root' | 'unknown';

/**
 * One minimized completed-span observation (M98g).
 *
 * `serviceAlias` and `operationAlias` are the display aliases the
 * application approved — never the raw service name or span name, which may
 * carry dynamic request paths. `traceId`/`spanId`/`parentSpanId` are
 * validated W3C lowercase-hex identifiers (all-zero rejected);
 * `parentSpanId` is present exactly when {@linkcode parentVisibility} is
 * `observed` or `remote-or-unobserved`. `links` carries at most eight
 * validated link identifier pairs; link attributes are never read.
 * `durationMs` is the span's measured duration; `ageMs` the monotonic time
 * since the span was retained. The span NAME, attributes, events, resource
 * labels, tracestate, baggage and exception data never enter the record.
 *
 * @since 0.8.0
 */
export interface TraceObservation {
  /** Dense, source-local sequence number. */
  readonly sequence: number;
  /** The approved display alias for the service. */
  readonly serviceAlias: string;
  /** The approved display alias for the exact raw span name. */
  readonly operationAlias: string;
  /** 32-character lowercase-hex trace id. */
  readonly traceId: string;
  /** 16-character lowercase-hex span id. */
  readonly spanId: string;
  /** 16-character lowercase-hex parent span id, when locally meaningful. */
  readonly parentSpanId?: string;
  /** Validated link identifier pairs, at most eight. */
  readonly links: readonly TraceLinkRelationship[];
  /** The span kind. */
  readonly kind: 'internal' | 'server' | 'client' | 'producer' | 'consumer';
  /** How the span completed. */
  readonly outcome: TraceOutcome;
  /** Measured span duration in milliseconds. */
  readonly durationMs: number;
  /** Monotonic ms since the span was retained. */
  readonly ageMs: number;
  /** What the source knows about the span's parent. */
  readonly parentVisibility: TraceParentVisibility;
}

/**
 * One page of completed, sampled span observations from the tracing
 * inspector (M98g), read non-destructively.
 *
 * `after`/`next`/`lost` follow the M98a cursor contract of
 * {@linkcode DiagnosticsBatch} exactly: `after` is exclusive, a cursor older
 * than the oldest retained span returns the oldest retained spans with the
 * skipped sequences reported in `lost` (per batch, never cumulative), and
 * `next` is the last returned sequence — or the requested cursor when
 * nothing was returned, so polling an idle application re-sends the same
 * cursor. `droppedSpans` counts spans dropped before the ring (saturating):
 * a name outside the approved `operations` map, or a span whose projected
 * identifiers, kind or status failed validation. No absolute time is
 * carried: `ageMs` describes arrival at this process only.
 *
 * @since 0.8.0
 */
export interface TraceDiagnosticsBatch {
  /** Contract version. */
  readonly version: 1;
  /** The instance UUID the batch was read for; equals the requested one. */
  readonly instanceId: string;
  /** The inspector's availability state. */
  readonly state: TraceSourceState;
  /** What completed-span population the tracing stack makes observable. */
  readonly coverage: TraceCoverage;
  /** Auto-instrumentation families whose spans can appear; empty when none. */
  readonly instrumentation: readonly TraceInstrumentationKind[];
  /** The configured sampler description. */
  readonly sampler: TraceSamplerDescription;
  /** Frozen spans with sequence numbers greater than the requested cursor. */
  readonly records: readonly TraceObservation[];
  /** Last returned sequence, or the requested cursor when nothing was returned. */
  readonly next: number;
  /** Ring sequences evicted between the requested cursor and the first returned record. */
  readonly lost: number;
  /** `true` once the source has closed and retains nothing. */
  readonly closed: boolean;
  /** Spans dropped before entering the ring (saturating). */
  readonly droppedSpans: number;
}

/**
 * Read-only trace diagnostics source — the surface the TelemetryPlugin
 * ALWAYS registers under {@linkcode CAPABILITIES.TRACE_DIAGNOSTICS} and the
 * DiagnosticsPlugin consumes to serve `GET /v1/traces`.
 *
 * Synchronous by contract: `read` returns already-captured, frozen data and
 * never creates, ends, exports or flushes a span, and never touches the
 * exporter or its processor. A source whose plugin was not configured for
 * observation answers `disabled`; one whose tracing stack cannot supply
 * completed spans answers `unsupported` with the fixed coverage reason.
 *
 * @example
 * ```typescript
 * const source = ctx.services.get<ITraceDiagnosticsSource>(
 *   CAPABILITIES.TRACE_DIAGNOSTICS,
 * );
 * const batch = source.read(instanceId, 0, 128);
 * ```
 * @since 0.8.0
 */
export interface ITraceDiagnosticsSource {
  /**
   * Returns the retained span observations after `after`, oldest first.
   *
   * @param instanceId - The non-empty instance UUID to bind the batch to
   * @param after - Source-local sequence cursor; `0` starts at the oldest retained span
   * @param limit - Maximum spans to return, 1–128 (default 128)
   * @returns A deeply frozen {@linkcode TraceDiagnosticsBatch} whose
   * `instanceId` exactly equals the argument
   * @throws {RangeError} When `instanceId` is not a non-empty string, when
   * `after` is not a non-negative safe integer, when `limit` is not an
   * integer from 1 to 128, or when `after` is beyond the source's current
   * sequence — with a fixed message that never echoes the value
   */
  read(instanceId: string, after: number, limit?: number): TraceDiagnosticsBatch;
}

/**
 * The authorization operation a retained decision explained (M98h).
 *
 * The four names map one-to-one onto the synchronous `IAuthorizationService`
 * methods the RBAC service implements: `role` and `permission` are the single
 * checks, `any-role` the short-circuiting `hasAnyRole`, and `all-permissions`
 * the short-circuiting `hasAllPermissions`. The vocabulary is fixed — a
 * decision is never described by an application-supplied operation name.
 *
 * @since 0.8.0
 */
export type AuthorizationDecisionOperation = 'role' | 'permission' | 'any-role' | 'all-permissions';

/**
 * Why the RBAC evaluator reached a decision's result (M98h).
 *
 * The vocabulary names the FIXED mechanism the evaluator used, not a policy
 * name: `direct-role`/`inherited-role` for a role check, `direct-permission` /
 * `direct-wildcard` / `role-permission` / `role-wildcard` for a permission
 * check, `not-held` for a single check that found no grant, and the two
 * compound outcomes `compound-satisfied`/`compound-unsatisfied`. Every step
 * in a compound decision carries one of the single-check reasons; the
 * compound reason describes the loop's overall stop.
 *
 * @since 0.8.0
 */
export type AuthorizationDecisionReason =
  | 'direct-role'
  | 'inherited-role'
  | 'direct-permission'
  | 'direct-wildcard'
  | 'role-permission'
  | 'role-wildcard'
  | 'not-held'
  /** A scoped token was refused by the confinement cap (added in 0.13.0). */
  | 'token-confined'
  | 'compound-satisfied'
  | 'compound-unsatisfied';

/**
 * One evaluated step of a compound authorization decision (M98h).
 *
 * A step records ONLY what the evaluator actually ran: the single-check
 * reason it produced, the approved alias of the rule that was requested, and
 * — for a satisfied role or permission check — the approved alias of the
 * granting role. `ruleAlias` is present only for a step that named a requested
 * rule; an unevaluated compound branch has no step at all, and a step never
 * carries a rule name that was not approved.
 *
 * @since 0.8.0
 */
export interface AuthorizationDecisionStep {
  /** The approved display alias of the requested rule. */
  readonly ruleAlias: string;
  /** How this single check resolved. */
  readonly reason: AuthorizationDecisionReason;
  /** The approved alias of the granting role, when the check was granted through one. */
  readonly viaRoleAlias?: string;
}

/**
 * One observed authorization decision, as the RBAC source retains it (M98h).
 *
 * The record describes the evaluation that PRODUCED the returned boolean — it
 * is never a replay. `id` is an opaque, per-source sequential `d<N>` identifier
 * carrying no rule or principal identity. `result` is the authoritative
 * decision the service returned. `ruleAliases` is the COMPLETE requested rule
 * set, de-duplicated in first-requested order (so at most 128 entries) —
 * every one of them approved, or the whole decision was dropped before
 * buffering — while `steps` holds at most 16 EVALUATED steps: a single check
 * carries exactly one, a compound carries one per input actually evaluated,
 * and unevaluated compound branches have no step at all. `stepsEvaluated` is
 * the TRUE evaluated count (saturating) and `stepsTruncated` is `true` exactly
 * when the evaluation ran more than 16 steps — a decision that evaluated
 * exactly 16 is complete and reports `false`, so a consumer can never mistake
 * a full list for a truncated one. `viaRoleAlias` is the approved alias of the
 * granting role, when the decision was granted through a single identifiable
 * one. The observation carries no principal, request, route, credential,
 * claim, resource, raw rule, error, or arbitrary detail field.
 *
 * @since 0.8.0
 */
export interface AuthorizationDecisionObservation {
  /** Dense, source-local sequence number. */
  readonly sequence: number;
  /** Opaque per-source sequential decision identifier (`d<N>`). */
  readonly id: string;
  /** Which authorization operation produced the decision. */
  readonly operation: AuthorizationDecisionOperation;
  /** The authoritative decision the service returned. */
  readonly result: boolean;
  /** The complete set of distinct requested rules, every entry an approved alias. */
  readonly ruleAliases: readonly string[];
  /** Evaluated steps, at most 16; one per input actually evaluated. */
  readonly steps: readonly AuthorizationDecisionStep[];
  /** The true evaluated step count (saturating). */
  readonly stepsEvaluated: number;
  /** `true` when the evaluation ran more steps than the retained list holds. */
  readonly stepsTruncated: boolean;
  /** The approved alias of the granting role, when granted through a single identifiable one. */
  readonly viaRoleAlias?: string;
  /** The fixed reason the evaluator reached the result. */
  readonly reason: AuthorizationDecisionReason;
  /** The approved policy revision alias, present only when configured. */
  readonly policyRevision?: string;
  /** Monotonic ms since the decision was retained. */
  readonly ageMs: number;
}

/**
 * Availability of the authorization-diagnostics inspector (M98h), from the
 * AuthPlugin's own source.
 *
 * `disabled` — the application did not pass the AuthPlugin's
 * `authorizationDiagnostics` option (whether or not RBAC is configured): no
 * collector or ring exists. This is the owning plugin's answer, distinct from
 * `unsupported`.
 * `no-data` — observation is active and nothing has been retained yet.
 * `ready` — observation is active and at least one decision has been retained.
 * `unsupported` — observation cannot explain enforcement: the coverage names
 * why — RBAC was not configured, the registry lacks the non-resolving
 * identity predicate, or the authorization provider was replaced.
 * `collection-failed` is a CONNECTOR-side answer only (the registered source
 * threw or answered a shape that failed validation); a source never reports
 * it about itself.
 *
 * @since 0.8.0
 */
export type AuthorizationSourceState =
  'disabled' | 'no-data' | 'ready' | 'unsupported' | 'collection-failed';

/**
 * Why the authorization inspector cannot explain enforcement (M98h).
 *
 * `rbac-not-configured` — observation was opted into but the AuthPlugin
 * registered no authorization service (no `rbac` option), so there is no
 * first-party RBAC to observe.
 * `provider-identity-unavailable` — the registry lacks the optional
 * `isCurrent` identity predicate, so the source cannot verify it is still the
 * authoritative provider without resolving a replacement factory.
 * `custom-provider` — the current `CAPABILITIES.AUTHORIZATION` provider is not
 * the exact `RbacService` instance the plugin created, so a decision it
 * returns cannot be explained by the first-party evaluator.
 * `unknown` — the responder cannot name a reason: the connector answering
 * with no authorization source registered at all, or a client answering
 * locally before any server exchange. Availability is reported, never
 * improvised.
 *
 * @since 0.8.0
 */
export type AuthorizationCoverage =
  'rbac-not-configured' | 'provider-identity-unavailable' | 'custom-provider' | 'unknown';

/**
 * One page of authorization decision explanations from the authorization
 * inspector (M98h), read non-destructively.
 *
 * `after`/`next`/`lost` follow the M98a cursor contract of
 * {@linkcode DiagnosticsBatch} exactly: `after` is exclusive, a cursor older
 * than the oldest retained decision returns the oldest retained decisions with
 * the skipped sequences reported in `lost` (per batch, never cumulative), and
 * `next` is the last returned sequence — or the requested cursor when nothing
 * was returned, so polling an idle application re-sends the same cursor.
 * `droppedUnapproved` counts decisions dropped BEFORE buffering because a
 * requested rule lacked an approved alias (saturating) — an unapproved
 * GRANTING role never drops a decision, it is only omitted as a
 * `viaRoleAlias`; those
 * consume no sequence, so they appear in neither `lost` nor the ring. No
 * absolute time is carried: `ageMs` describes arrival at this process only.
 *
 * @since 0.8.0
 */
export interface AuthorizationDiagnosticsBatch {
  /** Contract version. */
  readonly version: 1;
  /** The instance UUID the batch was read for; equals the requested one. */
  readonly instanceId: string;
  /** The inspector's availability state. */
  readonly state: AuthorizationSourceState;
  /** Why the inspector cannot explain enforcement, when `unsupported`. */
  readonly coverage?: AuthorizationCoverage;
  /** Frozen decisions with sequence numbers greater than the requested cursor. */
  readonly decisions: readonly AuthorizationDecisionObservation[];
  /** Last returned sequence, or the requested cursor when nothing was returned. */
  readonly next: number;
  /** Ring sequences evicted between the requested cursor and the first returned decision. */
  readonly lost: number;
  /** `true` once the source has closed and retains nothing. */
  readonly closed: boolean;
  /** Decisions dropped for an unapproved rule alias (saturating). */
  readonly droppedUnapproved: number;
}

/**
 * Read-only authorization-diagnostics source — the surface the AuthPlugin
 * registers under {@linkcode CAPABILITIES.AUTHORIZATION_DIAGNOSTICS} and the
 * DiagnosticsPlugin consumes to serve `GET /v1/authorization`.
 *
 * Synchronous by contract: `read` returns already-captured, frozen data and
 * never evaluates a role, permission or wildcard, resolves a service, or
 * mutates state. A source whose RBAC was not configured, whose registry lacks
 * the identity predicate, or whose provider was replaced answers `unsupported`
 * with the fixed coverage reason; one not opted into observation answers
 * `disabled`.
 *
 * @example
 * ```typescript
 * const source = ctx.services.get<IAuthorizationDiagnosticsSource>(
 *   CAPABILITIES.AUTHORIZATION_DIAGNOSTICS,
 * );
 * const batch = source.read(instanceId, 0, 128);
 * ```
 * @since 0.8.0
 */
export interface IAuthorizationDiagnosticsSource {
  /**
   * Returns the retained decision explanations after `after`, oldest first.
   *
   * @param instanceId - The non-empty instance UUID to bind the batch to
   * @param after - Source-local sequence cursor; `0` starts at the oldest retained decision
   * @param limit - Maximum decisions to return, 1–128 (default 128)
   * @returns A deeply frozen {@linkcode AuthorizationDiagnosticsBatch} whose
   * `instanceId` exactly equals the argument
   * @throws {RangeError} When `instanceId` is not a non-empty string, when
   * `after` is not a non-negative safe integer, when `limit` is not an
   * integer from 1 to 128, or when `after` is beyond the source's current
   * sequence — with a fixed message that never echoes the value
   */
  read(instanceId: string, after: number, limit?: number): AuthorizationDiagnosticsBatch;
}

/**
 * The fixed cache backend operations a cache diagnostics source counts
 * (M98i). `getOrSet` is not an operation of its own: its internal `get` and
 * `set` backend calls are counted as those operations.
 *
 * @since 0.8.0
 */
export type CacheDiagnosticsOperation = 'get' | 'set' | 'delete' | 'has' | 'clear';

/**
 * Cumulative counters for one (source alias, operation) pair (M98i).
 *
 * Every settled backend call increments `count` and exactly one of
 * `succeeded` (fulfilled) or `failed` (rejected, or threw synchronously).
 * The detail counters increment only on a SUCCESSFUL call of their matching
 * operation: `hits`/`misses` for `get` (non-null / `null` result),
 * `present`/`absent` for `has`, `removed`/`notRemoved` for `delete`. `set`
 * and `clear` carry only the outcome counters; every non-applicable counter
 * is `0`. Every counter saturates independently at
 * `Number.MAX_SAFE_INTEGER`. No eviction count exists: a miss is never
 * reported as an eviction. `lastDurationMs` is the integer duration, on the
 * runtime's monotonic clock, of the most recently settled TIMED call — a
 * source may time only a sample of calls (the built-in cache source times
 * the first call per operation and one in every eight after it) — and is
 * `null` when no call in the current retention window was timed. `ageMs` is
 * the elapsed time since the most recent settled call, timed or not. Keys, prefixes, values, factory
 * results and errors are never carried.
 *
 * @since 0.8.0
 */
export interface CacheDiagnosticsRecord {
  /** The configured source alias (always equal to the snapshot's alias). */
  readonly alias: string;
  /** The backend operation these counters describe. */
  readonly operation: CacheDiagnosticsOperation;
  /** Settled calls observed. */
  readonly count: number;
  /** Integer ms of the most recent timed call; `null` when none was timed. */
  readonly lastDurationMs: number | null;
  /** Monotonic ms since the last settled call. */
  readonly ageMs: number;
  /** Fulfilled calls. */
  readonly succeeded: number;
  /** Rejected (or synchronously throwing) calls. */
  readonly failed: number;
  /** Successful `get` calls answering a non-null value. */
  readonly hits: number;
  /** Successful `get` calls answering `null`. */
  readonly misses: number;
  /** Successful `has` calls answering `true`. */
  readonly present: number;
  /** Successful `has` calls answering `false`. */
  readonly absent: number;
  /** Successful `delete` calls answering `true`. */
  readonly removed: number;
  /** Successful `delete` calls answering `false`. */
  readonly notRemoved: number;
}

/**
 * One cache source's snapshot (M98i): the counters its owned `CacheService`
 * observed.
 *
 * `coverage` is always `owned-instance`: the source describes the
 * `CacheService` its own plugin created, never whatever is currently
 * registered under the cache token, never direct store calls, and never a
 * replacement service. `alias` is `null` exactly when the plugin was not
 * opted into observation (`state: 'disabled'`). `dropped` counts
 * observations for which no record slot was available (saturating). A
 * collection failure clears `records` and reports `collection-failed`.
 *
 * @since 0.8.0
 */
export interface CacheDiagnosticsSnapshot {
  /** The source's own availability state. */
  readonly state: DiagnosticsInspectorState;
  /** The configured display alias, or `null` when disabled. */
  readonly alias: string | null;
  /** Always `owned-instance`: only the plugin's own service is observed. */
  readonly coverage: 'owned-instance';
  /** Retained counters, one per observed operation. */
  readonly records: readonly CacheDiagnosticsRecord[];
  /** Observations that found no free record slot (saturating). */
  readonly dropped: number;
}

/**
 * Read-only cache diagnostics source — the surface every CachePlugin
 * instance registers under {@linkcode CAPABILITIES.CACHE_DIAGNOSTICS} as a
 * MULTI provider (M98i), so named cache instances stay independently
 * observable. The DiagnosticsPlugin reads every source to serve
 * `GET /v1/cache`.
 *
 * Synchronous by contract: `snapshot()` returns already-counted, frozen data
 * and never performs a cache operation, resolves the cache capability, or
 * probes a backend.
 *
 * @example
 * ```typescript
 * const sources = ctx.services.getAll<ICacheDiagnosticsSource>(
 *   CAPABILITIES.CACHE_DIAGNOSTICS,
 * );
 * const snapshots = sources.map((source) => source.snapshot());
 * ```
 * @since 0.8.0
 */
export interface ICacheDiagnosticsSource {
  /**
   * Returns the source's current counters.
   *
   * @returns A deeply frozen {@linkcode CacheDiagnosticsSnapshot}
   */
  snapshot(): CacheDiagnosticsSnapshot;
}

/**
 * The cache diagnostics response the connector serves for `GET /v1/cache`
 * (M98i).
 *
 * `sources` lists every registered cache source in registration order under
 * a session-local `sourceId` (`s1`…`s16`). `state` is `unsupported` when no
 * source is registered; otherwise `ready` if any source is ready, then
 * `collection-failed`, `stale`, `no-data`, `disabled` in that priority.
 *
 * @since 0.8.0
 */
export interface CacheDiagnosticsResponse {
  /** Contract version. */
  readonly version: 1;
  /** The instance UUID the response was read for. */
  readonly instanceId: string;
  /** The aggregate availability state. */
  readonly state: DiagnosticsInspectorState;
  /** One snapshot per registered source, in registration order. */
  readonly sources: readonly {
    /** The session-local source identifier. */
    readonly sourceId: string;
    /** The source's snapshot. */
    readonly snapshot: CacheDiagnosticsSnapshot;
  }[];
}

/**
 * How one observed dispatch work item completed (M98j). `publish` records
 * describe the dispatch itself; `handler` records describe one handler
 * invocation underneath a publication.
 *
 * @since 0.8.0
 */
export type EventObservationOperation = 'publish' | 'handler';

/**
 * The event-dispatch inspector's availability state (M98j), from one
 * EventsPlugin-owned source.
 *
 * `disabled` — the EventsPlugin is registered but the application did not
 * pass the `diagnostics` option: no collector exists and nothing is
 * observed. This is the owning plugin's answer, distinct from
 * `unsupported`. `no-data` — observation is active and no approved alias
 * has been observed yet. `ready` — at least one retained record is fresh.
 * `stale` — records exist but every one is older than the 30-second stale
 * threshold (records are dropped at the 60-second retention window).
 * `collection-failed` — either the source latched it itself (its monotonic
 * clock or bookkeeping failed; capture stops until the source is recreated)
 * or the connector substituted it for a source that threw or answered a
 * shape that failed validation.
 *
 * @since 0.8.0
 */
export type EventDiagnosticsState =
  'disabled' | 'no-data' | 'ready' | 'stale' | 'collection-failed';

/**
 * The coverage an event source reports (M98j): always `owned-instance` —
 * the observations describe only the bus instance the source was attached
 * to at registration. A custom replacement registered later under the
 * application capability is outside this source's coverage and is never
 * mislabeled as observed.
 *
 * @since 0.8.0
 */
export type EventDiagnosticsCoverage = 'owned-instance';

/**
 * One aggregated dispatch observation for one approved alias and operation
 * (M98j).
 *
 * `alias` is the display alias the application approved for the exact event
 * type — never the type itself, which may carry domain naming. Every
 * counter is a cumulative, non-negative safe integer saturating at
 * `Number.MAX_SAFE_INTEGER`; nonapplicable counters stay zero (`noSubscribers`
 * applies only to `publish`). `count` counts settled observations, not
 * in-flight calls. `lastDurationMs` is the integer millisecond duration of
 * the most recently settled observation, or `null` before the first one.
 * `ageMs` is monotonic time since that settlement (since the most recent
 * start while nothing has settled yet). `started` is counted when a boundary
 * begins, so `started - count` is the number still in flight — a hung
 * handler is visible before it settles. Handler identities and
 * names are excluded by construction: handlers of one approved event type
 * aggregate under the type's single approved alias.
 *
 * @since 0.8.0
 */
export interface EventDiagnosticsRecord {
  /** The approved display alias for the event type. */
  readonly alias: string;
  /** Which dispatch boundary the record measures. */
  readonly operation: EventObservationOperation;
  /** Settled observations counted since the source was created. */
  readonly count: number;
  /** Boundaries started, counted at the start; `started - count` are in flight. */
  readonly started: number;
  /** Observations that completed normally. */
  readonly succeeded: number;
  /** Observations whose handler threw or whose dispatch rejected. */
  readonly failed: number;
  /** Publications that found no subscriber (zero for `handler`). */
  readonly noSubscribers: number;
  /** Duration of the most recent settled observation, or `null` before one. */
  readonly lastDurationMs: number | null;
  /** Monotonic ms since the most recent settled observation. */
  readonly ageMs: number;
}

/**
 * An immutable, bounded snapshot of one source's event observations (M98j).
 *
 * The snapshot is deeply frozen; `records` carries at most one record per
 * (alias, operation) tuple the approved map produced, within the fixed 64
 * per-source slots. `dropped` counts tuples ignored at capacity (saturating).
 * The exact UTF-8 byte length of the compact `JSON.stringify` of this object
 * is bounded by the connector's response budget.
 *
 * @since 0.8.0
 */
export interface EventDiagnosticsSnapshot {
  /** The source's own inspector state. */
  readonly state: EventDiagnosticsState;
  /** The configured display alias for this bus instance; `null` when disabled. */
  readonly alias: string | null;
  /** Always `owned-instance`: this bus instance only. */
  readonly coverage: EventDiagnosticsCoverage;
  /** Retained records, in stable (alias, operation) order. */
  readonly records: readonly EventDiagnosticsRecord[];
  /** Tuples ignored at the fixed per-source capacity (saturating). */
  readonly dropped: number;
}

/**
 * The event-dispatch inspector's response as the diagnostics connector
 * serves `GET /v1/event` (M98j).
 *
 * `state` is `unsupported` when no event source is registered, otherwise
 * `ready` when any source is `ready`, else the first of
 * `collection-failed`/`stale`/`no-data`/`disabled` found among the sources;
 * per-source states stay visible in {@linkcode sources}. `sourceId` is a
 * session-local positional identifier `s1`…`s16` in registration order.
 *
 * @since 0.8.0
 */
export interface EventDiagnosticsResponse {
  /** Contract version. */
  readonly version: 1;
  /** The instance UUID the response was read for. */
  readonly instanceId: string;
  /** The aggregate inspector state. */
  readonly state: DiagnosticsInspectorState;
  /** One entry per registered source, in registration order. */
  readonly sources: readonly {
    /** Session-local positional `s<N>` source identifier. */
    readonly sourceId: string;
    /** The source's snapshot, or a value-free `collection-failed` one. */
    readonly snapshot: EventDiagnosticsSnapshot;
  }[];
}

/**
 * Read-only event-dispatch diagnostics source — the surface every
 * EventsPlugin instance registers under {@linkcode CAPABILITIES.EVENTS_DIAGNOSTICS}
 * as a MULTI provider, so bus instances stay independently observable. The
 * DiagnosticsPlugin consumes every registered source to serve
 * `GET /v1/event`.
 *
 * Synchronous by contract: `snapshot()` returns already-captured, frozen
 * data and never publishes an event, invokes a handler, enumerates
 * subscriptions, or mutates the bus. A source whose plugin was not
 * configured for observation answers `disabled` with a `null` alias.
 *
 * @example
 * ```typescript
 * const sources = ctx.services.getAll<IEventDiagnosticsSource>(
 *   CAPABILITIES.EVENTS_DIAGNOSTICS,
 * );
 * const snapshot = sources[0].snapshot();
 * ```
 * @since 0.8.0
 */
export interface IEventDiagnosticsSource {
  /**
   * Returns the current aggregated dispatch observations of the owned bus
   * instance.
   *
   * @returns A deeply frozen {@linkcode EventDiagnosticsSnapshot}
   */
  snapshot(): EventDiagnosticsSnapshot;
}

/**
 * The kind of realtime component a built-in realtime diagnostics source
 * observes (M98l). Fixed when the source is constructed and never inferred
 * from an alias, a source id or registration order.
 *
 * @since 0.8.0
 */
export type RealtimeSourceKind = 'websocket' | 'sse' | 'backplane';

/**
 * The fixed operations a realtime diagnostics source counts (M98l).
 *
 * A `websocket` or `sse` source counts `open`, `close` and `send`; a
 * `backplane` source counts `backplane-publish` and `backplane-receive`. Any
 * other pairing is refused by the connector and the client.
 *
 * @since 0.8.0
 */
export type RealtimeObservationOperation =
  'open' | 'close' | 'send' | 'backplane-publish' | 'backplane-receive';

/**
 * Whether a realtime source's current-state gauges were read (M98l).
 *
 * `available` — both gauges were read from the owning plugin's own service
 * and are current non-negative integers (a measured `0` is a real zero).
 * `unsupported` — the source's kind has no gauges (a backplane).
 * `disabled` — the source is not observing (not opted in, or closed), and the
 * gauge reader was not called. `collection-failed` — the read failed. Every
 * state except `available` carries `null` for both values.
 *
 * @since 0.8.0
 */
export type RealtimeGaugeState = 'available' | 'unsupported' | 'disabled' | 'collection-failed';

/**
 * A realtime source's current-state gauges (M98l): the open connections and
 * the groups (WebSocket rooms or SSE channels) the owning plugin's own
 * service holds right now. Gauges never expire for lack of traffic; they are
 * read fresh on every read of an enabled, healthy source.
 *
 * @since 0.8.0
 */
export interface RealtimeDiagnosticsGauges {
  /** Whether the values below were read. */
  readonly state: RealtimeGaugeState;
  /** Open connections; `null` unless {@linkcode state} is `available`. */
  readonly openConnections: number | null;
  /** Rooms or channels held; `null` unless {@linkcode state} is `available`. */
  readonly groups: number | null;
}

/**
 * Cumulative counters for one realtime operation of one source (M98l).
 *
 * Every settled observation increments `count` and exactly one of
 * `succeeded` or `failed`; every counter saturates at
 * `Number.MAX_SAFE_INTEGER`. `backpressureCloses` is a number only for an
 * `sse` source's `close` record — the closes its backlog guard caused, a
 * subset of `failed` — and `null` everywhere else, so a measured zero is
 * distinguishable from "not supported". `lastDurationMs` is a number only for
 * `backplane-publish`, the one operation that settles asynchronously; every
 * other operation is instantaneous and carries `null`. `ageMs` is monotonic
 * time since the most recent observation. A record expires 60 seconds after
 * its last observation. No frame, message, name, identifier, close reason or
 * error is ever carried.
 *
 * @since 0.8.0
 */
export interface RealtimeDiagnosticsRecord {
  /** The source's configured alias (always equal to the snapshot's alias). */
  readonly alias: string;
  /** The operation these counters describe. */
  readonly operation: RealtimeObservationOperation;
  /** Settled observations. */
  readonly count: number;
  /** Integer ms of the last `backplane-publish`; `null` for every other operation. */
  readonly lastDurationMs: number | null;
  /** Monotonic ms since the most recent observation. */
  readonly ageMs: number;
  /** Observations that completed normally. */
  readonly succeeded: number;
  /** Observations that failed. */
  readonly failed: number;
  /** SSE backlog closes on an `sse` `close` record; `null` everywhere else. */
  readonly backpressureCloses: number | null;
}

/**
 * One realtime source's snapshot (M98l).
 *
 * `coverage` is always `owned-instance`: the source describes the service or
 * transport its own plugin created, never a replacement registered later
 * and never a `'custom'` backplane transport. `sourceKind` is fixed at
 * construction; `unknown` appears only in the connector's own value-free
 * snapshot for a source that threw or failed validation. `alias` is `null`
 * exactly when the source is not observing (`disabled`) or in that synthetic
 * snapshot. `dropped` counts observations for which no record slot was
 * available (saturating); a built-in source has at most three records and
 * never drops.
 *
 * @since 0.8.0
 */
export interface RealtimeDiagnosticsSnapshot {
  /** The source's own availability state. */
  readonly state: DiagnosticsInspectorState;
  /** The configured display alias, or `null` when disabled. */
  readonly alias: string | null;
  /** The observed component's kind, or `unknown` for the connector's synthetic failure. */
  readonly sourceKind: RealtimeSourceKind | 'unknown';
  /** Always `owned-instance`: only the plugin's own component is observed. */
  readonly coverage: 'owned-instance';
  /** Current-state gauges, outside the expiring records. */
  readonly gauges: RealtimeDiagnosticsGauges;
  /** Retained counters, one per observed operation. */
  readonly records: readonly RealtimeDiagnosticsRecord[];
  /** Observations that found no free record slot (saturating). */
  readonly dropped: number;
}

/**
 * Read-only realtime diagnostics source — the surface the WebSocket, SSE and
 * realtime-backplane plugins each register under
 * {@linkcode CAPABILITIES.REALTIME_DIAGNOSTICS} as a MULTI provider (M98l).
 * The DiagnosticsPlugin reads every source to serve `GET /v1/realtime`.
 *
 * Synchronous by contract: `snapshot()` returns already-counted data plus, for
 * an enabled websocket or sse source, two size getters of the owning plugin's
 * own service. It never sends, closes, publishes, subscribes, creates or
 * enumerates a room or channel, or resolves a service.
 *
 * @example
 * ```typescript
 * const sources = ctx.services.getAll<IRealtimeDiagnosticsSource>(
 *   CAPABILITIES.REALTIME_DIAGNOSTICS,
 * );
 * const snapshots = sources.map((source) => source.snapshot());
 * ```
 * @since 0.8.0
 */
export interface IRealtimeDiagnosticsSource {
  /**
   * Returns the source's current counters and gauges.
   *
   * @returns A deeply frozen {@linkcode RealtimeDiagnosticsSnapshot}
   */
  snapshot(): RealtimeDiagnosticsSnapshot;
}

/**
 * The realtime diagnostics response the connector serves for
 * `GET /v1/realtime` (M98l).
 *
 * `sources` lists every registered realtime source in registration order
 * under a session-local `sourceId` (`s1`…`s16`). `state` is `unsupported`
 * when no source is registered; otherwise `ready` if any source is ready,
 * then `collection-failed`, `stale`, `no-data`, `disabled` in that priority.
 *
 * @since 0.8.0
 */
export interface RealtimeDiagnosticsResponse {
  /** Contract version. */
  readonly version: 1;
  /** The instance UUID the response was read for. */
  readonly instanceId: string;
  /** The aggregate availability state. */
  readonly state: DiagnosticsInspectorState;
  /** One snapshot per registered source, in registration order. */
  readonly sources: readonly {
    /** The session-local source identifier. */
    readonly sourceId: string;
    /** The source's snapshot. */
    readonly snapshot: RealtimeDiagnosticsSnapshot;
  }[];
}
/**
 * The fixed scheduler observation an {@linkcode ISchedulerDiagnosticsSource}
 * records (M98k). `fire` is one local timer fire of an approved job —
 * observed whether or not the fire proceeded, so contention and lock
 * failures are visible; `attempt` is one invocation of the application's
 * handler by the executor. A behaviour that declines a dispatch (never
 * calling `next()`, or throwing) invokes no handler and records no attempt;
 * the fire still reports the dispatch's settlement.
 * The vocabulary is fixed — a fire is never described by a schedule kind or
 * an application string.
 *
 * @since 0.8.0
 */
export type SchedulerDiagnosticsOperation = 'fire' | 'attempt';

/**
 * Cumulative counters for one (approved job alias, operation) pair of one
 * scheduler source (M98k).
 *
 * `count` counts settled observations, never currently active calls. On a
 * `fire` record it is local timer fires observed; `started` the fires that
 * entered local dispatch (fire slot claimed AND the handler mutex
 * acquired); `contended` the fires skipped because the fire slot was
 * claimed by another replica, or the registration-time delay slot was not
 * this replica's, or the overlap mutex was held elsewhere; `lockFailed` the
 * fires skipped because a lock operation rejected during the skip-decision;
 * `succeeded`/`failed` the dispatches that settled fulfilled or
 * rejected-after-their-final-attempt; `lastLatenessMs` the last fire's
 * `max(0, actualStart - intendedFire)` in wall-clock milliseconds — a
 * skipped local fire is never a globally missed execution, so no missed
 * counter exists; `retryAttempts` is nonapplicable and `0`.
 *
 * On an `attempt` record `count` is settled handler attempts; `started` the
 * handler invocations begun; `succeeded`/`failed` the settled outcomes;
 * `retryAttempts` the attempts numbered above 1; `contended` and
 * `lockFailed` are nonapplicable and `0`; `lastLatenessMs` is nonapplicable
 * and `0` — lateness is a property of the fire, reported there only.
 *
 * Every counter saturates independently at `Number.MAX_SAFE_INTEGER` and is
 * a finite non-negative safe integer; durations are integer milliseconds on
 * the runtime's monotonic clock; `lastDurationMs` is `null` exactly when no
 * settled observation of this tuple has carried a duration in the current
 * retention window. Cumulative within the retention window: an expired
 * record is cleared and starts from zero. No job name, cron expression,
 * payload, lock key or token, or thrown value is ever carried; the record's
 * `alias` is the application-approved job alias — never the raw name.
 *
 * @since 0.8.0
 */
export interface SchedulerDiagnosticsRecord {
  /** The approved display alias of the job these counters describe. */
  readonly alias: string;
  /** Which observation these counters describe. */
  readonly operation: SchedulerDiagnosticsOperation;
  /** Settled observations recorded. */
  readonly count: number;
  /** Integer ms of the most recent settled duration; `null` when none. */
  readonly lastDurationMs: number | null;
  /** Monotonic ms since the most recent settled observation. */
  readonly ageMs: number;
  /** Observations that entered their measured unit (a dispatch or attempt). */
  readonly started: number;
  /** Observations that settled successfully. */
  readonly succeeded: number;
  /** Observations that settled with a failure. */
  readonly failed: number;
  /** Fires skipped by contention; `0` on `attempt` records. */
  readonly contended: number;
  /** Fires skipped by a lock failure; `0` on `attempt` records. */
  readonly lockFailed: number;
  /** Attempts numbered above the first; `0` on `fire` records. */
  readonly retryAttempts: number;
  /** Wall-clock ms the last fire started late; `0` on `attempt` records. */
  readonly lastLatenessMs: number;
}

/**
 * One scheduler source's snapshot (M98k): the observations its owned
 * `SchedulerService` and executor made.
 *
 * `coverage` is always `owned-instance`: the source describes the service
 * its own plugin created — including if that service was later replaced
 * under the scheduler token, which the source does not observe; a custom
 * replacement's behavior is never represented. `alias` is the configured
 * SOURCE alias, `null` exactly when the plugin was not opted into
 * observation (`state: 'disabled'`); a record's `alias` is the approved JOB
 * alias, a different namespace. At most 64 (job alias, operation) records
 * are retained; `dropped` counts observations for which no slot was free
 * (saturating). A collection failure clears `records` and reports
 * `collection-failed` carrying no records.
 *
 * @since 0.8.0
 */
export interface SchedulerDiagnosticsSnapshot {
  /** The source's own availability state. */
  readonly state: DiagnosticsInspectorState;
  /** The configured display alias of the source, or `null` when disabled. */
  readonly alias: string | null;
  /** Always `owned-instance`: only the plugin's own service is observed. */
  readonly coverage: 'owned-instance';
  /** Retained counters, one per (job alias, operation) tuple. */
  readonly records: readonly SchedulerDiagnosticsRecord[];
  /** Observations that found no free record slot (saturating). */
  readonly dropped: number;
}

/**
 * Read-only scheduler diagnostics source — the surface every SchedulerPlugin
 * instance registers under {@linkcode CAPABILITIES.SCHEDULER_DIAGNOSTICS} as
 * a MULTI provider (M98k), so the token never collides with another source's
 * provider (one SchedulerPlugin per application; other code may add sources).
 * The DiagnosticsPlugin reads every source to serve `GET /v1/scheduler`.
 *
 * Synchronous by contract: `snapshot()` returns already-counted, frozen data
 * and never acquires a lock, invokes a handler, reads the job registry, or
 * probes a backend. A read never claims global or cluster completeness: a
 * skipped local fire is not a globally missed execution.
 *
 * @example
 * ```typescript
 * const sources = ctx.services.getAll<ISchedulerDiagnosticsSource>(
 *   CAPABILITIES.SCHEDULER_DIAGNOSTICS,
 * );
 * const snapshots = sources.map((source) => source.snapshot());
 * ```
 * @since 0.8.0
 */
export interface ISchedulerDiagnosticsSource {
  /**
   * Returns the source's current counters.
   *
   * @returns A deeply frozen {@linkcode SchedulerDiagnosticsSnapshot}
   */
  snapshot(): SchedulerDiagnosticsSnapshot;
}

/**
 * The scheduler diagnostics response the connector serves for
 * `GET /v1/scheduler` (M98k).
 *
 * `sources` lists every registered scheduler source in registration order
 * under a session-local `sourceId` (`s1`…`s16`). `state` is `unsupported`
 * when no source is registered; otherwise `ready` if any source is ready,
 * then `collection-failed`, `stale`, `no-data`, `disabled`, `unsupported`
 * in that priority order, with each individual state still visible in its
 * entry.
 *
 * @since 0.8.0
 */
export interface SchedulerDiagnosticsResponse {
  /** Contract version. */
  readonly version: 1;
  /** The instance UUID the response was read for. */
  readonly instanceId: string;
  /** The aggregate availability state. */
  readonly state: DiagnosticsInspectorState;
  /** One snapshot per registered source, in registration order. */
  readonly sources: readonly {
    /** The session-local source identifier. */
    readonly sourceId: string;
    /** The source's snapshot. */
    readonly snapshot: SchedulerDiagnosticsSnapshot;
  }[];
}

/**
 * The status class of the last response an outbound HTTP diagnostics source
 * observed (M98n). An integer status in `200..599` maps to its class; every
 * other value — `0` from an opaque or opaqueredirect response, a `1xx` a
 * fetch never exposes, a non-integer, an out-of-range number — is `other`, so
 * a raw status number never reaches the wire.
 *
 * @since 0.8.0
 */
export type OutboundHttpStatusClass = '2xx' | '3xx' | '4xx' | '5xx' | 'other';

/**
 * Cumulative attempt counters for one outbound HTTP diagnostics source
 * (M98n).
 *
 * `started` counts delegations begun and `count` counts settled attempts, so
 * `started - count` is the attempts in flight. Every settled attempt
 * increments exactly one of `responses` (the fetch resolved — an HTTP error
 * status is a response) or `failures` (it rejected or threw), so
 * `responses + failures === count` and `count <= started` always hold.
 * `lastStatusClass` is `null` until a response settles; `lastDurationMs` is
 * the integer monotonic time to headers of the last settled attempt, `null`
 * until one settles; `ageMs` is the time since the last start or settlement.
 * No URL, host, header, body, signal or error is ever carried.
 *
 * @since 0.8.0
 */
export interface OutboundHttpDiagnosticsRecord {
  /** The configured source alias (always equal to the snapshot's alias). */
  readonly alias: string;
  /** The one fixed operation this source counts. */
  readonly operation: 'attempt';
  /** Delegations begun. */
  readonly started: number;
  /** Attempts settled. */
  readonly count: number;
  /** Attempts that resolved (any HTTP status). */
  readonly responses: number;
  /** Attempts that rejected or threw. */
  readonly failures: number;
  /** Status class of the last response; `null` until one settles. */
  readonly lastStatusClass: OutboundHttpStatusClass | null;
  /** Integer ms of the last settled attempt; `null` until one settles. */
  readonly lastDurationMs: number | null;
  /** Monotonic ms since the last start or settlement. */
  readonly ageMs: number;
}

/**
 * One outbound HTTP diagnostics source's snapshot (M98n): the attempts made
 * through one `createObservedFetch` helper.
 *
 * `coverage` is always `owned-instance`: only calls made through that
 * helper's `fetch` are observed, never any other fetch in the process. At
 * most one record exists. `alias` is `null` exactly when the helper is closed
 * (`state: 'disabled'`). `ready`/`stale` carry one record; `disabled`,
 * `no-data` and `collection-failed` carry none.
 *
 * @since 0.8.0
 */
export interface OutboundHttpDiagnosticsSnapshot {
  /** The source's own availability state. */
  readonly state: DiagnosticsInspectorState;
  /** The configured display alias, or `null` when closed. */
  readonly alias: string | null;
  /** Always `owned-instance`. */
  readonly coverage: 'owned-instance';
  /** At most one record. */
  readonly records: readonly OutboundHttpDiagnosticsRecord[];
}

/**
 * Read-only outbound HTTP diagnostics source — what the SDK's
 * `createObservedFetch` helper registers under
 * {@linkcode CAPABILITIES.OUTBOUND_HTTP_DIAGNOSTICS} as a MULTI provider
 * (M98n). The DiagnosticsPlugin reads every source to serve
 * `GET /v1/outbound-http`.
 *
 * Synchronous by contract: `snapshot()` returns already-counted, frozen data
 * and never performs a request.
 *
 * @example
 * ```typescript
 * const sources = ctx.services.getAll<IOutboundHttpDiagnosticsSource>(
 *   CAPABILITIES.OUTBOUND_HTTP_DIAGNOSTICS,
 * );
 * const snapshots = sources.map((source) => source.snapshot());
 * ```
 * @since 0.8.0
 */
export interface IOutboundHttpDiagnosticsSource {
  /**
   * Returns the source's current counters.
   *
   * @returns A deeply frozen {@linkcode OutboundHttpDiagnosticsSnapshot}
   */
  snapshot(): OutboundHttpDiagnosticsSnapshot;
}

/**
 * The outbound HTTP diagnostics response the connector serves for
 * `GET /v1/outbound-http` (M98n).
 *
 * `sources` lists every registered source in registration order under a
 * session-local `sourceId` (`s1`…`s16`). `state` is `unsupported` when no
 * source is registered; otherwise `ready` if any source is ready, then
 * `collection-failed`, `stale`, `no-data`, `disabled` in that priority.
 *
 * @since 0.8.0
 */
export interface OutboundHttpDiagnosticsResponse {
  /** Contract version. */
  readonly version: 1;
  /** The instance UUID the response was read for. */
  readonly instanceId: string;
  /** The aggregate availability state. */
  readonly state: DiagnosticsInspectorState;
  /** One snapshot per registered source, in registration order. */
  readonly sources: readonly {
    /** The session-local source identifier. */
    readonly sourceId: string;
    /** The source's snapshot. */
    readonly snapshot: OutboundHttpDiagnosticsSnapshot;
  }[];
}

/**
 * The fixed storage operations a storage diagnostics source counts (M98m).
 *
 * `getStream` records the acquisition of the stream (or, for a provider
 * without native streaming, the buffered read behind the fallback) and its
 * outcome — never transfer progress, and never a completion claim.
 *
 * @since 0.8.0
 */
export type StorageDiagnosticsOperation =
  'put' | 'get' | 'delete' | 'exists' | 'getSignedUrl' | 'getStream';

/**
 * Cumulative counters for one (source alias, operation) pair (M98m).
 *
 * Every settled service operation increments `count` and exactly one of
 * `succeeded` (fulfilled) or `failed` (rejected, or threw synchronously);
 * `count` is the saturating sum of the two. `lastDurationMs` is the integer
 * duration, on the runtime's monotonic clock, of the most recently settled
 * call, and is `null` for `getSignedUrl`, which records outcome and age only.
 * `lastBytes` is a number only after a SUCCESSFUL `put` (the application's
 * argument) or `get` (the application's result); a zero length is a real
 * zero. It is `null` after a failure and for every other operation —
 * including `getStream`, even when it takes the buffered fallback. `ageMs` is the elapsed time since
 * the most recent settled call. Age, duration and bytes describe the same
 * last settlement. Paths, bytes, metadata, signed URLs and errors are never
 * carried.
 *
 * @since 0.8.0
 */
export interface StorageDiagnosticsRecord {
  /** The configured source alias (always equal to the snapshot's alias). */
  readonly alias: string;
  /** The operation these counters describe. */
  readonly operation: StorageDiagnosticsOperation;
  /** Settled operations observed. */
  readonly count: number;
  /** Integer ms of the last settled call; `null` for `getSignedUrl`. */
  readonly lastDurationMs: number | null;
  /** Monotonic ms since the last settled call. */
  readonly ageMs: number;
  /** Fulfilled calls. */
  readonly succeeded: number;
  /** Rejected (or synchronously throwing) calls. */
  readonly failed: number;
  /** Bytes of the last successful `put`/`get`; `null` everywhere else. */
  readonly lastBytes: number | null;
}

/**
 * One storage source's snapshot (M98m): the counters its owned
 * `StorageService` observed.
 *
 * `coverage` is always `owned-instance`: the source describes the
 * `StorageService` its own plugin created, never whatever is currently
 * registered under the storage token, and never a replacement service.
 * `alias` is `null` exactly when the plugin was not opted into observation
 * (`state: 'disabled'`). `dropped` counts operations that ran unobserved
 * because the source's active-observation budget was full (saturating). A
 * collection failure clears `records` and reports `collection-failed`.
 *
 * @since 0.8.0
 */
export interface StorageDiagnosticsSnapshot {
  /** The source's own availability state. */
  readonly state: DiagnosticsInspectorState;
  /** The configured display alias, or `null` when disabled. */
  readonly alias: string | null;
  /** Always `owned-instance`: only the plugin's own service is observed. */
  readonly coverage: 'owned-instance';
  /** Retained counters, at most one per fixed operation. */
  readonly records: readonly StorageDiagnosticsRecord[];
  /** Observations that ran unobserved for want of an active token (saturating). */
  readonly dropped: number;
}

/**
 * Read-only storage diagnostics source — the surface every StoragePlugin
 * instance registers under {@linkcode CAPABILITIES.STORAGE_DIAGNOSTICS} as a
 * MULTI provider (M98m), so multiple storage instances stay independently
 * observable. The DiagnosticsPlugin reads every source to serve
 * `GET /v1/storage`.
 *
 * Synchronous by contract: `snapshot()` returns already-counted, frozen data
 * and never performs a storage operation, resolves the storage capability, or
 * probes a backend.
 *
 * @example
 * ```typescript
 * const sources = ctx.services.getAll<IStorageDiagnosticsSource>(
 *   CAPABILITIES.STORAGE_DIAGNOSTICS,
 * );
 * const snapshots = sources.map((source) => source.snapshot());
 * ```
 * @since 0.8.0
 */
export interface IStorageDiagnosticsSource {
  /**
   * Returns the source's current counters.
   *
   * @returns A deeply frozen {@linkcode StorageDiagnosticsSnapshot}
   */
  snapshot(): StorageDiagnosticsSnapshot;
}

/**
 * The storage diagnostics response the connector serves for
 * `GET /v1/storage` (M98m).
 *
 * `sources` lists every registered storage source in registration order under
 * a session-local `sourceId` (`s1`…`s16`). `state` is `unsupported` when no
 * source is registered; otherwise `ready` if any source is ready, then
 * `collection-failed`, `stale`, `no-data`, `disabled` in that priority.
 *
 * @since 0.8.0
 */
export interface StorageDiagnosticsResponse {
  /** Contract version. */
  readonly version: 1;
  /** The instance UUID the response was read for. */
  readonly instanceId: string;
  /** The aggregate availability state. */
  readonly state: DiagnosticsInspectorState;
  /** One snapshot per registered source, in registration order. */
  readonly sources: readonly {
    /** The session-local source identifier. */
    readonly sourceId: string;
    /** The source's snapshot. */
    readonly snapshot: StorageDiagnosticsSnapshot;
  }[];
}
