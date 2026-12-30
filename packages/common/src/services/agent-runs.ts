/** Durable agent-run ports. No SDK or database dependency. @module */
import type { HandlerResult, IRequestContext } from '../http.ts';
import type { WritePrecondition } from './write-precondition.ts';

/** JSON persisted across processes. @since 0.12.0 */
export type AgentRunJson =
  | null
  | boolean
  | number
  | string
  | readonly AgentRunJson[]
  | { readonly [key: string]: AgentRunJson };
/** Durable run state. @since 0.12.0 */
export type AgentRunStatus = 'running' | 'waiting' | 'ready' | 'completed' | 'failed' | 'cancelled';
/** Run identity, lease and committed log counters. @since 0.12.0 */
export interface AgentRunRow {
  /** Stable persisted row identifier. */
  readonly id: string;
  /** Persisted tenant id; the empty string denotes a tenant-less run. */
  readonly tenantId: string;
  /** Original authenticated subject, or null when absent. */
  readonly principalId: string | null;
  /** Registered definition name. */
  readonly definition: string;
  /** Definition version stamped at creation. */
  readonly version: string;
  /** Persisted lifecycle state. */
  readonly status: AgentRunStatus;
  /** Original JSON model input. */
  readonly input: readonly AgentRunJson[];
  /** Current instance id, or the empty string when unheld. */
  readonly leaseOwner: string;
  /** Monotonically increasing fencing token. */
  readonly leaseVersion: number;
  /** Wall-clock lease deadline in milliseconds. */
  readonly leaseUntil: number;
  /** Exclusive committed entry sequence bound. */
  readonly entryCount: number;
  /** Approval child ids made visible by a fenced commit on this row. */
  readonly approvalIds: readonly string[];
  /** Exclusive committed chunk-batch sequence bound. */
  readonly chunkCount: number;
  /** Chunk-batch boundary of the model attempt. */
  readonly stepChunkStart: number;
  /** Hash of the tool call whose last attempt timed out, or empty when none. @since 0.12.0 */
  readonly toolTimeoutKey: string;
  /** Consecutive timed-out attempts of that tool call. @since 0.12.0 */
  readonly toolTimeouts: number;
  /**
   * Takeovers of this run after its holder stopped without handing it over,
   * since its last committed step. @since 0.15.0
   */
  readonly crashes: number;
  /** Whether cancellation has been requested. */
  readonly cancelRequested: boolean;
  /** Value-free terminal failure code, or null. */
  readonly error: string | null;
  /** Wall-clock creation time in milliseconds. */
  readonly createdAt: number;
  /** Wall-clock last transition time in milliseconds. */
  readonly updatedAt: number;
}
/** One committed model response or tool result. @since 0.12.0 */
export interface AgentRunEntryRow {
  /** Stable persisted row identifier. */
  readonly id: string;
  /** Parent run id. */
  readonly runId: string;
  /** Persisted tenant id; the empty string denotes a tenant-less run. */
  readonly tenantId: string;
  /** Ordered sequence within the run. */
  readonly seq: number;
  /** Whether this entry records a model response or tool result. */
  readonly kind: 'model' | 'tool';
  /** Persisted model messages in order. */
  readonly messages: readonly AgentRunJson[];
  /** SDK finish reason for a model entry, or null. */
  readonly finishReason: string | null;
  /** JSON SDK model usage, or null for tools. */
  readonly usage: AgentRunJson;
  /** SDK tool-call id. */
  readonly toolCallId: string | null;
  /** Model-call chunk boundary; null for tool entries. */
  readonly stepChunkStart: number | null;
}
/** A committed, ordered batch of SDK UI chunks. @since 0.12.0 */
export interface AgentRunChunkBatch {
  /** Stable persisted row identifier. */
  readonly id: string;
  /** Parent run id. */
  readonly runId: string;
  /** Persisted tenant id; the empty string denotes a tenant-less run. */
  readonly tenantId: string;
  /** Ordered sequence within the run. */
  readonly seq: number;
  /** Lease version of the holder that wrote the batch; part of each event id. */
  readonly leaseVersion: number;
  /** Ordered JSON UI-message chunks. */
  readonly chunks: readonly AgentRunJson[];
}
/** Server-owned, single-use approval decision. @since 0.12.0 */
export interface AgentRunApprovalRow {
  /** Stable persisted row identifier. */
  readonly id: string;
  /** Parent run id. */
  readonly runId: string;
  /** Persisted tenant id; the empty string denotes a tenant-less run. */
  readonly tenantId: string;
  /** Ordered sequence within the run. */
  readonly seq: number;
  /** SDK tool-call id. */
  readonly toolCallId: string;
  /** Application tool name. */
  readonly toolName: string;
  /** The value the tool's input schema produced, as JSON; the raw input when it is not JSON. */
  readonly input: AgentRunJson;
  /** Persisted lifecycle state. */
  readonly status: 'pending' | 'approved' | 'denied' | 'expired';
  /** Wall-clock approval deadline in milliseconds. */
  readonly deadline: number;
  /** Deciding principal id, or null. */
  readonly decidedBy: string | null;
  /** Wall-clock decision time, or null. */
  readonly decidedAt: number | null;
  /** Decision or expiry reason, or null. */
  readonly reason: string | null;
}
/** One approval of a run, as `get` shows it. @since 0.15.0 */
export type AgentRunApprovalView = Omit<AgentRunPendingApproval, 'definition' | 'principalId'>;
/** Tenant-scoped page-reload representation. @since 0.12.0 */
export interface AgentRunView {
  /** Stable persisted row identifier. */
  readonly id: string;
  /** Persisted lifecycle state. */
  readonly status: AgentRunStatus;
  /** Registered definition name. */
  readonly definition: string;
  /** Definition version stamped at creation. */
  readonly version: string;
  /** Persisted model messages in order. */
  readonly messages: readonly AgentRunJson[];
  /** Approvals that wait for a decision; empty for a run that has ended. */
  readonly pendingApprovals: readonly AgentRunApprovalView[];
  /**
   * The whole conversation as AI SDK UI messages: the input messages, then
   * one assistant message holding every committed step. @since 0.15.0
   */
  readonly uiMessages: readonly AgentRunJson[];
  /** Value-free terminal failure code, or null. */
  readonly error?: string;
  /**
   * Why a completed run ended: the last model entry's finish reason, or
   * `max-steps` when that reason is `tool-calls` (a completed run ends on
   * `tool-calls` only at `maxSteps`). Usual values are `stop`, `length`,
   * `content-filter` and `max-steps`. Left out when there is no model entry
   * or the run is not completed. @since 0.15.0
   */
  readonly finishReason?: string;
}
/** One run as shown by `list`: identity, state and times, and nothing else. @since 0.15.0 */
export interface AgentRunSummary {
  /** Stable persisted row identifier. */
  readonly id: string;
  /** Registered definition name. */
  readonly definition: string;
  /** Definition version stamped at creation. */
  readonly version: string;
  /** Persisted lifecycle state. */
  readonly status: AgentRunStatus;
  /** Original authenticated subject, or null when absent. */
  readonly principalId: string | null;
  /** Value-free terminal failure code; left out when there is none. */
  readonly error?: string;
  /** Wall-clock creation time in milliseconds. */
  readonly createdAt: number;
  /** Wall-clock last transition time in milliseconds. */
  readonly updatedAt: number;
}
/** Options for `list`; the tenant always comes from the request. @since 0.15.0 */
export interface AgentRunListOptions {
  /** When given, only runs in this status. */
  readonly status?: AgentRunStatus;
  /** When given, only runs with this principal; `null` finds runs without one. */
  readonly principalId?: string | null;
  /** Maximum runs to return, an integer from 1 to 100; defaults to 25. */
  readonly limit?: number;
  /** `cursor` of the previous `list` result. Its text is opaque and gives no permission. */
  readonly cursor?: string;
}
/** One page of `list` results, newest first. @since 0.15.0 */
export interface AgentRunList {
  /** The visible runs, newest first. */
  readonly runs: readonly AgentRunSummary[];
  /** Opaque position to pass as `cursor` for the next page, when more may follow. */
  readonly cursor?: string;
}
/** One pending approval as shown by `listApprovals`, with its run's identity. @since 0.15.0 */
export interface AgentRunPendingApproval {
  /** Stable persisted approval row identifier. */
  readonly id: string;
  /** Parent run id. */
  readonly runId: string;
  /** SDK tool-call id. */
  readonly toolCallId: string;
  /** Application tool name. */
  readonly toolName: string;
  /** The value the tool's input schema produced, as JSON; the raw input when it is not JSON. */
  readonly input: AgentRunJson;
  /** Persisted lifecycle state. */
  readonly status: AgentRunApprovalRow['status'];
  /** Wall-clock approval deadline in milliseconds. */
  readonly deadline: number;
  /** Registered definition name of the run. */
  readonly definition: string;
  /** Original authenticated subject of the run, or null when absent. */
  readonly principalId: string | null;
}
/** Options for `listApprovals`; the tenant always comes from the request. @since 0.15.0 */
export interface AgentRunApprovalListOptions {
  /** Maximum approvals to return, an integer from 1 to 100; defaults to 25. */
  readonly limit?: number;
  /** `cursor` of the previous `listApprovals` result. Its text is opaque and gives no permission. */
  readonly cursor?: string;
}
/** One page of `listApprovals` results, soonest deadline first. @since 0.15.0 */
export interface AgentRunApprovalList {
  /** The visible pending approvals, soonest deadline first. */
  readonly approvals: readonly AgentRunPendingApproval[];
  /** Opaque position to pass as `cursor` for the next page, when more may follow. */
  readonly cursor?: string;
}
/** Counts of conditional changes made by one bounded sweep. @since 0.12.0 */
export interface AgentRunSweepReport {
  /** Number of approvals expired in this sweep. */
  readonly expired: number;
  /** Number of leases acquired for recovery. */
  readonly resumed: number;
  /** Number of terminal runs purged. */
  readonly purged: number;
}
/**
 * One keyset page of runs for one tenant, newest first. @since 0.15.0
 */
export interface AgentRunListQuery {
  /** Tenant whose runs are listed; the empty string is a tenant value. */
  readonly tenantId: string;
  /** When given, only runs in this status. */
  readonly status?: AgentRunStatus;
  /** When given, only runs with this principal; `null` finds runs without one. */
  readonly principalId?: string | null;
  /**
   * When given, only runs without a principal, runs owned by
   * `principalId` when it is a string, or runs whose definition is listed.
   */
  readonly visibleTo?: {
    /** Principal whose own runs are visible, or `null` for none. */
    readonly principalId: string | null;
    /** Definition names whose runs are visible. */
    readonly definitions: readonly string[];
  };
  /** Position to read after, by `createdAt` then `id`, both descending. */
  readonly after?: { readonly createdAt: number; readonly id: string };
  /** Maximum number of rows to read. */
  readonly limit: number;
}
/** A page of listed runs. @since 0.15.0 */
export interface AgentRunListPage {
  /** The readable runs read, newest first. */
  readonly runs: readonly AgentRunRow[];
  /**
   * Position of the last row read, present when the page read `limit` rows,
   * so more may follow. A page can hold fewer rows than were read.
   */
  readonly next?: { readonly createdAt: number; readonly id: string };
}
/** One keyset page of pending approvals for one tenant. @since 0.15.0 */
export interface AgentRunPendingQuery {
  /** Tenant whose approvals are listed. */
  readonly tenantId: string;
  /** Approvals with a deadline at or after this time are listed. */
  readonly now: number;
  /** Position to read after, by `deadline` then `id`, both ascending. */
  readonly after?: { readonly deadline: number; readonly id: string };
  /** Maximum number of approvals to read. */
  readonly limit: number;
}
/** A page of pending approvals with their runs. @since 0.15.0 */
export interface AgentRunPendingPage {
  /** The approvals read whose runs are readable and still open, in order. */
  readonly approvals: readonly {
    /** The pending approval. */
    readonly approval: AgentRunApprovalRow;
    /** The run carrying the approval. */
    readonly run: AgentRunRow;
  }[];
  /**
   * Position of the last approval read, present when the page read `limit`
   * approvals, so more may follow. A page can hold fewer approvals than
   * were read.
   */
  readonly next?: { readonly deadline: number; readonly id: string };
}
/** Persistence port; all holder mutations are fenced. @since 0.12.0 */
export interface IAgentRunStore {
  /** Probe conditional writes before registration succeeds. */
  verify(): Promise<void>;
  /** Insert a new run. */
  create(row: AgentRunRow): Promise<void>;
  /** Read by id. */
  get(id: string): Promise<AgentRunRow | null>;
  /** Compare-and-set; null means a lost race. */
  update(
    id: string,
    where: WritePrecondition,
    data: Partial<AgentRunRow>,
  ): Promise<AgentRunRow | null>;
  /** Append then conditionally advance entryCount; raises lease lost on conflict. */
  appendEntry(run: AgentRunRow, entry: AgentRunEntryRow): Promise<AgentRunRow>;
  /** Append then conditionally advance chunkCount; raises lease lost on conflict. */
  appendChunks(run: AgentRunRow, batch: AgentRunChunkBatch): Promise<AgentRunRow>;
  /** Read only entries below the committed counter. */
  entries(run: AgentRunRow): Promise<readonly AgentRunEntryRow[]>;
  /** Read only batches below the committed counter, starting at from. */
  chunks(run: AgentRunRow, from: number): Promise<readonly AgentRunChunkBatch[]>;
  /** Insert a pending approval while holding the run lease. */
  createApproval(run: AgentRunRow, approval: AgentRunApprovalRow): Promise<AgentRunRow>;
  /** Read approvals belonging to a run. */
  approvals(runId: string): Promise<readonly AgentRunApprovalRow[]>;
  /** Single decision; null means another decision won. */
  decide(id: string, data: Partial<AgentRunApprovalRow>): Promise<AgentRunApprovalRow | null>;
  /** Bounded query of overdue pending approvals. */
  expired(now: number, limit: number): Promise<readonly AgentRunApprovalRow[]>;
  /** Bounded query of ready or abandoned runs; now already includes skew. */
  resumable(now: number, limit: number): Promise<readonly AgentRunRow[]>;
  /** Bounded query of old terminal runs. */
  terminal(before: number, limit: number): Promise<readonly AgentRunRow[]>;
  /** Delete a terminal run's children, then the run itself conditionally. */
  purge(run: AgentRunRow, limit?: number): Promise<boolean>;
  /**
   * Read one tenant's runs, newest first, after an optional keyset cursor.
   * Unreadable rows are left out without being changed. @since 0.15.0
   */
  list(query: AgentRunListQuery): Promise<AgentRunListPage>;
  /**
   * Read one tenant's pending approvals at or after `now`, with their runs,
   * after an optional keyset cursor. @since 0.15.0
   */
  pendingApprovals(query: AgentRunPendingQuery): Promise<AgentRunPendingPage>;
}
/** Durable run API registered under CAPABILITIES.AGENT_RUNS. @since 0.12.0 */
export interface IAgentRunService {
  /** Create and detach execution using server-owned identity. */
  start(
    ctx: IRequestContext,
    definition: string,
    input: { messages: readonly AgentRunJson[] },
  ): Promise<{ runId: string }>;
  /**
   * Create and detach a run for an explicit server-owned identity, without a request.
   * No request background hook is called. On Workers execution continues in this process,
   * or the next sweep picks it up after eviction.
   * @param identity - Tenant id and non-empty principal id, or null for no principal
   * @param definition - Registered definition name
   * @param input - Initial JSON messages
   * @returns The persisted run id
   * @throws {AgentRunStateError} For an invalid identity or input
   * @throws {AgentRunDefinitionError} For an unknown definition or a closed service
   * @since 0.13.0
   */
  startAs(
    identity: { readonly tenantId: string; readonly principalId: string | null },
    definition: string,
    input: { messages: readonly AgentRunJson[] },
  ): Promise<{ runId: string }>;
  /** Replay and tail the SDK UI stream. */
  respond(ctx: IRequestContext, runId: string): Promise<HandlerResult>;
  /** Authorize and atomically decide one pending approval. */
  decide(
    ctx: IRequestContext,
    runId: string,
    approvalId: string,
    decision: { approved: boolean; reason?: string },
  ): Promise<void>;
  /** Request cancellation, aborting a local holder immediately. */
  cancel(ctx: IRequestContext, runId: string): Promise<void>;
  /**
   * Request cancellation for an explicit server-owned identity, without a
   * request. The run's tenant and principal must both match the identity,
   * else the same 404 as a missing run; no access callback or background
   * hook runs. A parked run resumes without a request context.
   * @param identity - Tenant id and non-empty principal id, or null for no principal
   * @param runId - Run to cancel
   * @returns Nothing
   * @throws {AgentRunStateError} For an invalid identity, or when the run is terminal
   * @throws {AgentRunNotFoundError} For a run whose identity does not match
   * @since 0.15.0
   */
  cancelAs(
    identity: { readonly tenantId: string; readonly principalId: string | null },
    runId: string,
  ): Promise<void>;
  /**
   * Restart a failed run from its committed entries, keeping finished tools
   * and approvals. Access is the same as `cancel`.
   * @param ctx - Request whose tenant and principal authorize the retry
   * @param runId - Run to restart
   * @returns Nothing; the run resumes in the background
   * @throws {AgentRunNotFoundError} For a missing or inaccessible run
   * @throws {AgentRunStateError} Unless the run is failed and still retained
   * @since 0.15.0
   */
  retry(ctx: IRequestContext, runId: string): Promise<void>;
  /**
   * Restart a failed run for an explicit server-owned identity, without a
   * request. The run's tenant and principal must both match the identity,
   * else the same 404 as a missing run; no access callback runs.
   * @param identity - Tenant id and non-empty principal id, or null for no principal
   * @param runId - Run to restart
   * @returns Nothing; the run resumes in the background
   * @throws {AgentRunStateError} For an invalid identity, or unless the run is
   *   failed and still retained
   * @throws {AgentRunNotFoundError} For a run whose identity does not match
   * @since 0.15.0
   */
  retryAs(
    identity: { readonly tenantId: string; readonly principalId: string | null },
    runId: string,
  ): Promise<void>;
  /** Read status, messages and pending approvals. */
  get(ctx: IRequestContext, runId: string): Promise<AgentRunView>;
  /**
   * Read status, messages and pending approvals for an explicit
   * server-owned identity, without a request. The run's tenant and
   * principal must both match the identity, else the same 404 as a
   * missing run; no access callback runs.
   * @param identity - Tenant id and non-empty principal id, or null for no principal
   * @param runId - Run to read
   * @returns The run view
   * @throws {AgentRunStateError} For an invalid identity
   * @throws {AgentRunNotFoundError} For a run whose identity does not match
   * @since 0.15.0
   */
  getAs(
    identity: { readonly tenantId: string; readonly principalId: string | null },
    runId: string,
  ): Promise<AgentRunView>;
  /**
   * List the runs of the request's tenant that the caller may access,
   * newest first. Every returned row passes the same access check as `get`;
   * the tenant comes from the request, never from the options.
   * @param ctx - Request whose tenant and principal authorize the list
   * @param options - Status, principal, limit and opaque cursor filters
   * @returns One page of run summaries, with a cursor when more may follow
   * @throws {AgentRunStateError} With status `400` for invalid options or cursor
   * @throws {Error} With a `503` or `500` hint when nobody could tell who the caller is
   * @since 0.15.0
   */
  list(ctx: IRequestContext, options?: AgentRunListOptions): Promise<AgentRunList>;
  /**
   * List the tenant's pending approvals the caller may access or decide,
   * soonest deadline first. Every returned approval passes the same check as
   * `decide`; the tenant comes from the request, never from the options.
   * @param ctx - Request whose tenant and principal authorize the list
   * @param options - Limit and opaque cursor
   * @returns One page of pending approvals, with a cursor when more may follow
   * @throws {AgentRunStateError} With status `400` for invalid options or cursor
   * @throws {Error} With a `503` or `500` hint when nobody could tell who the caller is
   * @since 0.15.0
   */
  listApprovals(
    ctx: IRequestContext,
    options?: AgentRunApprovalListOptions,
  ): Promise<AgentRunApprovalList>;
  /** Expire approvals, recover abandoned runs and purge retention. */
  sweep(): Promise<AgentRunSweepReport>;
}
