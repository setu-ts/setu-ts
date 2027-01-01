import {
  AgentRunDefinitionError,
  AgentRunLeaseLostError,
  AgentRunNotFoundError,
  AgentRunStateError,
  callbackAnswers,
  observeCallback,
} from '@setu-ts/common';
import type { CallbackAnswers } from '@setu-ts/common';
import type {
  AgentRunRow,
  AgentRunJson,
  AgentRunView,
  AgentRunSweepReport,
  AgentRunList,
  AgentRunListOptions,
  AgentRunPendingApproval,
  AgentRunApprovalList,
  AgentRunApprovalListOptions,
  HandlerResult,
  IAgentRunStore,
  IAgentRunService,
  IIdempotencyService,
  ILogger,
  IRequestContext,
  IRuntimeServices,
  IServiceRegistry,
} from '@setu-ts/common';
import type { AgentRunContext, AgentRunDefinition } from '../definitions/define-agent-run.ts';
import type { ResolvedOptions } from '../option-checks.ts';
import { errorLabel } from '../log/error-label.ts';
import type { AiRuntime } from '../runtime/ai-runtime.ts';
import type { LoopHooks } from '../loop/step-loop.ts';
import { stepLoop } from '../loop/step-loop.ts';
import { claim, Lease, RunHandOver } from '../lease/lease.ts';
import { ChunkLog } from '../log/chunk-log.ts';
import { respond, terminal } from '../log/respond.ts';
import { uiMessages } from '../log/ui-messages.ts';
import { messages, json, inputMessages } from '../loop/messages.ts';
import {
  approvalView,
  changeRun,
  decideApproval,
  live,
  mayDecide,
  parked,
  principalIdOf,
  unidentifiedCaller,
} from '../approvals/approvals.ts';
import { sweep } from '../sweep/sweep.ts';
import { collectPages, formatCursor, parseApprovalListOptions, parseListOptions } from './lists.ts';

/** Internal dependencies; hooks exist solely for deterministic crash tests. @internal */
export interface ServiceDeps {
  readonly store: IAgentRunStore;
  readonly runtime: IRuntimeServices;
  readonly services: IServiceRegistry;
  /** Present only when a definition names a tool in `transactionalTools`. */
  readonly idempotency?: IIdempotencyService;
  readonly ai: AiRuntime;
  readonly definitions: ReadonlyMap<string, AgentRunDefinition>;
  readonly options: ResolvedOptions;
  readonly background?: (ctx: IRequestContext, work: Promise<void>) => void;
  readonly onApprovalPending?: (approval: AgentRunPendingApproval, run: AgentRunContext) => unknown;
  readonly logger?: ILogger;
  readonly hooks?: LoopHooks;
}
const DAY_MS = 86_400_000;

/** Durable run coordinator; only public through IAgentRunService. @internal */
export class AgentRunService implements IAgentRunService {
  readonly deps: ServiceDeps;
  readonly active: Map<string, ChunkLog> = new Map();
  readonly work: Set<Promise<void>> = new Set();
  readonly #running = new Map<string, Promise<void>>();
  readonly owner: string;
  readonly #accessAnswers: CallbackAnswers;
  readonly #decideAnswers: CallbackAnswers;
  readonly #approvalAnswers: CallbackAnswers;
  #closed = false;
  #sweeping = false;
  readonly #claims: Set<Promise<void>> = new Set();
  readonly #approvalPending: Set<Promise<void>> = new Set();
  constructor(deps: ServiceDeps) {
    this.deps = deps;
    this.owner = deps.runtime.uuid();
    const answers = (option: string): CallbackAnswers =>
      callbackAnswers('agent-runs-plugin', option, () => deps.logger);
    this.#accessAnswers = answers('canAccess');
    this.#decideAnswers = answers('approval.canDecide');
    this.#approvalAnswers = answers('approval.tools');
  }
  /**
   * Read a run the request may see: same tenant, and allowed by the
   * definition's `canAccess` (default: the starting principal, or anyone in
   * the tenant for a run started without one). Every refusal is the same 404, or
   * the same 503/500 when nobody could tell who the caller is: a 404 would tell
   * the owner that the run is gone.
   */
  async #row(ctx: IRequestContext, id: string, access = true): Promise<AgentRunRow> {
    const run = await this.deps.store.get(id);
    if (!run || run.tenantId !== (ctx.request.tenant?.id ?? '')) throw this.#refusal(ctx);
    if (access && !(await this.#mayAccess(ctx, run))) throw this.#refusal(ctx);
    return run;
  }
  #refusal(ctx: IRequestContext): Error {
    return unidentifiedCaller(ctx) ?? new AgentRunNotFoundError();
  }
  async #rowForIdentity(
    identity: { readonly tenantId: string; readonly principalId: string | null },
    runId: string,
  ): Promise<AgentRunRow> {
    if (!this.#validIdentity(identity)) throw new AgentRunStateError();
    const run = await this.deps.store.get(runId);
    if (!run || run.tenantId !== identity.tenantId || run.principalId !== identity.principalId)
      throw new AgentRunNotFoundError();
    return run;
  }
  async #mayAccess(ctx: IRequestContext, run: AgentRunRow): Promise<boolean> {
    const definition = this.deps.definitions.get(run.definition);
    if (!definition?.canAccess)
      return run.principalId === null || ctx.request.user?.id === run.principalId;
    const answer: unknown = await definition.canAccess(ctx.request.user, this.#context(run));
    return this.#accessAnswers.yesNo(answer, false);
  }
  /**
   * Whether the caller may read the run, or may decide its approvals: the
   * access rule and the decision rule, asked once each at most. Used by
   * `decide` and by `listApprovals`.
   */
  async #mayAccessOrDecide(ctx: IRequestContext, run: AgentRunRow): Promise<boolean> {
    if (await this.#mayAccess(ctx, run)) return true;
    const definition = this.deps.definitions.get(run.definition);
    return (
      definition !== undefined &&
      (await mayDecide(definition, run, this.#context(run), ctx, this.#decideAnswers))
    );
  }
  /** Warn once, with no value, when an approval-pending callback fails. */
  #warnApprovalCallback(approval: AgentRunPendingApproval, error: unknown): void {
    this.deps.logger?.warn('Agent run approval callback failed.', {
      definition: approval.definition,
      tool: approval.toolName,
      error: errorLabel(error),
    });
  }
  /**
   * Call `onApprovalPending` without holding the run: a throw or a rejection
   * is one warn, and the returned promise never rejects. `drain` waits for it.
   */
  #notifyApprovalPending(approval: AgentRunPendingApproval, run: AgentRunContext): Promise<void> {
    const settled = (async () => {
      try {
        await this.deps.onApprovalPending?.(approval, run);
      } catch (error) {
        this.#warnApprovalCallback(approval, error);
      }
    })().finally(() => {
      this.#approvalPending.delete(settled);
    });
    this.#approvalPending.add(settled);
    return settled;
  }
  #context(run: AgentRunRow): AgentRunContext {
    return {
      runId: run.id,
      tenantId: run.tenantId,
      principalId: run.principalId,
      services: this.deps.services,
      signal: new AbortController().signal,
    };
  }
  async resume(run: AgentRunRow, ctx?: IRequestContext): Promise<boolean> {
    if (this.#closed || this.active.has(run.id)) return false;
    let finishClaim!: () => void;
    const claimDone = new Promise<void>((resolve) => {
      finishClaim = resolve;
    });
    this.#claims.add(claimDone);
    try {
      if (run.status === 'waiting') {
        if (
          run.leaseOwner !== '' &&
          this.deps.runtime.now() <= run.leaseUntil + this.deps.options.maxClockSkewMs
        )
          return false;
        if (
          !run.cancelRequested &&
          (await this.deps.store.approvals(run.id)).some((row) => row.status === 'pending')
        )
          return false;
        const ready = await this.deps.store.update(
          run.id,
          { status: 'waiting', leaseVersion: run.leaseVersion, leaseUntil: run.leaseUntil },
          { status: 'ready' },
        );
        if (!ready) return false;
        run = ready;
      }
      const lease = await claim(
        this.deps.store,
        this.deps.runtime,
        run,
        this.owner,
        this.deps.options.leaseMs,
        this.deps.options.maxClockSkewMs,
      );
      if (!lease) return false;
      if (this.#closed) {
        try {
          await lease.write({ status: 'ready', leaseOwner: '', leaseUntil: 0 });
        } catch {
          // The lease runs out on its own.
        }
        lease.stop();
        return false;
      }
      const log = new ChunkLog(lease, this.deps.options);
      this.active.set(run.id, log);
      // The run is released while its callbacks still work, so a slow one
      // cannot delay the decision; only the promise of `work` includes them.
      const callbacks: Promise<void>[] = [];
      const work: Promise<void> = stepLoop(lease, log, this.deps.definitions.get(run.definition), {
        ...this.deps,
        ...(this.deps.onApprovalPending === undefined
          ? {}
          : {
              onApprovalPending: (
                approval: AgentRunPendingApproval,
                run: AgentRunContext,
              ): void => {
                callbacks.push(this.#notifyApprovalPending(approval, run));
              },
            }),
        needsApprovalAnswers: this.#approvalAnswers,
        maxCrashes: this.deps.options.maxCrashes,
        // 30 days is the longest time `within` accepts.
        toolResultTtlMs: Math.min(this.deps.options.retentionMs + DAY_MS, 30 * DAY_MS),
      })
        .finally(() => {
          if (this.active.get(run.id) === log) this.active.delete(run.id);
          this.#running.delete(run.id);
        })
        .then(async () => {
          if (this.#closed) return;
          const current = await this.deps.store.get(run.id);
          if (current?.status === 'ready') await this.resume(current, ctx);
        })
        .catch(() => {
          // Leave a failed store operation for the sweep; no unfenced repair.
          lease.stop(true);
        })
        .then(async () => {
          // The store is no longer read; the callbacks are waited for separately.
          this.work.delete(work);
          await Promise.all(callbacks);
        });
      this.work.add(work);
      this.#running.set(run.id, work);
      if (ctx && this.deps.background !== undefined) {
        observeCallback(
          () => this.deps.background?.(ctx, work),
          (error: unknown) => {
            this.deps.logger?.warn('Agent run background callback failed.', {
              error: errorLabel(error),
            });
          },
        );
      }
      return true;
    } finally {
      this.#claims.delete(claimDone);
      finishClaim();
    }
  }
  /**
   * Creates a run using the request identity and its background hook.
   * @throws {TypeError} For a request user without a usable id, before storing anything
   * @throws {Error} With a `503` or `500` hint when nobody could tell who the caller is
   */
  async start(
    ctx: IRequestContext,
    name: string,
    input: { messages: readonly AgentRunJson[] },
  ): Promise<{ runId: string }> {
    return await this.#create(ctx.request.tenant?.id ?? '', principalIdOf(ctx), name, input, ctx);
  }
  /** Whether an explicit identity names a tenant and either a principal or `null`. */
  #validIdentity(identity: {
    readonly tenantId: string;
    readonly principalId: string | null;
  }): boolean {
    return (
      !!identity &&
      typeof identity.tenantId === 'string' &&
      (identity.principalId === null ||
        (typeof identity.principalId === 'string' && identity.principalId.length > 0))
    );
  }
  /**
   * Creates a run without a request or background hook; a later sweep recovers evicted work.
   * @param identity - Explicit server-owned tenant and principal identity
   * @param name - Registered definition name
   * @param input - Initial JSON messages
   * @returns The persisted run id
   * @throws {AgentRunStateError} For an invalid identity or input, before storing it
   * @throws {AgentRunDefinitionError} For an unknown definition or a closed service
   * @since 0.13.0
   */
  async startAs(
    identity: { readonly tenantId: string; readonly principalId: string | null },
    name: string,
    input: { messages: readonly AgentRunJson[] },
  ): Promise<{ runId: string }> {
    if (!this.#validIdentity(identity)) throw new AgentRunStateError();
    return await this.#create(identity.tenantId, identity.principalId, name, input);
  }
  async #create(
    tenantId: string,
    principalId: string | null,
    name: string,
    input: { messages: readonly AgentRunJson[] },
    ctx?: IRequestContext,
  ): Promise<{ runId: string }> {
    if (this.#closed) throw new AgentRunDefinitionError();
    const definition = this.deps.definitions.get(name);
    if (!definition) {
      let shown = '';
      for (const char of String(name).slice(0, 64)) {
        const code = char.codePointAt(0) ?? 0;
        shown += code < 0x20 || code === 0x7f ? '?' : char;
      }
      throw new AgentRunDefinitionError(`'${shown}' is not a registered agent run.`);
    }
    const messages: unknown = input?.messages;
    if (!Array.isArray(messages)) throw new AgentRunStateError(400);
    let encoded: string;
    try {
      encoded = JSON.stringify(messages);
    } catch {
      throw new AgentRunStateError(400);
    }
    if (new TextEncoder().encode(encoded).length > this.deps.options.maxInputBytes)
      throw new AgentRunStateError(413);
    const cleaned = inputMessages(messages);
    if (cleaned.length === 0) throw new AgentRunStateError(400);
    if (cleaned.some((message) => !this.deps.ai.isModelMessage(message)))
      throw new AgentRunStateError(400);
    const now = this.deps.runtime.now();
    const run: AgentRunRow = {
      id: this.deps.runtime.uuid(),
      tenantId,
      principalId,
      definition: definition.name,
      version: definition.version,
      status: 'running',
      input: cleaned,
      leaseOwner: '',
      leaseVersion: 0,
      leaseUntil: 0,
      entryCount: 0,
      approvalIds: [],
      chunkCount: 0,
      stepChunkStart: 0,
      toolTimeoutKey: '',
      toolTimeouts: 0,
      crashes: 0,
      cancelRequested: false,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    await this.deps.store.create(run);
    await this.resume(run, ctx);
    return { runId: run.id };
  }
  async respond(ctx: IRequestContext, runId: string): Promise<HandlerResult> {
    const row = await this.#row(ctx, runId);
    const local = this.active.get(runId);
    return respond(ctx, row, {
      store: this.deps.store,
      runtime: this.deps.runtime,
      headers: this.deps.ai.headers,
      pollIntervalMs: this.deps.options.pollIntervalMs,
      ...(local ? { local } : {}),
    });
  }
  async get(ctx: IRequestContext, runId: string): Promise<AgentRunView> {
    return this.#get(await this.#row(ctx, runId));
  }
  async getAs(
    identity: { readonly tenantId: string; readonly principalId: string | null },
    runId: string,
  ): Promise<AgentRunView> {
    return this.#get(await this.#rowForIdentity(identity, runId));
  }
  async list(ctx: IRequestContext, options?: AgentRunListOptions): Promise<AgentRunList> {
    const caller = principalIdOf(ctx);
    const parsed = parseListOptions(options);
    const tenantId = ctx.request.tenant?.id ?? '';
    const visibleTo = {
      principalId: caller,
      definitions: [...this.deps.definitions.values()]
        .filter((definition) => definition.canAccess !== undefined)
        .map((definition) => definition.name),
    };
    const { items, cursor } = await collectPages(
      parsed.limit,
      parsed.after,
      async (after) => {
        const page = await this.deps.store.list({
          tenantId,
          ...(parsed.status === undefined ? {} : { status: parsed.status }),
          ...(parsed.principalId === undefined ? {} : { principalId: parsed.principalId }),
          visibleTo,
          ...(after === undefined ? {} : { after }),
          limit: parsed.limit,
        });
        return { rows: page.runs, ...(page.next === undefined ? {} : { next: page.next }) };
      },
      // The tenant and principal again: a database may compare text without case.
      async (row) =>
        row.tenantId === tenantId &&
        (parsed.principalId === undefined || row.principalId === parsed.principalId) &&
        (await this.#mayAccess(ctx, row)),
      (row) => ({ createdAt: row.createdAt, id: row.id }),
    );
    return {
      runs: items.map((row) => ({
        id: row.id,
        definition: row.definition,
        version: row.version,
        status: row.status,
        principalId: row.principalId,
        ...(row.error === null ? {} : { error: row.error }),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      })),
      ...(cursor === undefined ? {} : { cursor: formatCursor(cursor.createdAt, cursor.id) }),
    };
  }
  async listApprovals(
    ctx: IRequestContext,
    options?: AgentRunApprovalListOptions,
  ): Promise<AgentRunApprovalList> {
    principalIdOf(ctx);
    const parsed = parseApprovalListOptions(options);
    const decisions = new Map<string, Promise<boolean>>();
    const visible = (run: AgentRunRow): Promise<boolean> => {
      let decision = decisions.get(run.id);
      if (decision === undefined) {
        decision = this.#mayAccessOrDecide(ctx, run);
        decisions.set(run.id, decision);
      }
      return decision;
    };
    const tenantId = ctx.request.tenant?.id ?? '';
    const now = this.deps.runtime.now();
    const { items, cursor } = await collectPages(
      parsed.limit,
      parsed.after,
      async (after) => {
        const page = await this.deps.store.pendingApprovals({
          tenantId,
          now,
          ...(after === undefined ? {} : { after }),
          limit: parsed.limit,
        });
        return { rows: page.approvals, ...(page.next === undefined ? {} : { next: page.next }) };
      },
      async ({ run }) => run.tenantId === tenantId && (await visible(run)),
      ({ approval }) => ({ deadline: approval.deadline, id: approval.id }),
    );
    return {
      approvals: items.map(({ approval, run }) => ({
        ...approvalView(approval),
        definition: run.definition,
        principalId: run.principalId,
      })),
      ...(cursor === undefined ? {} : { cursor: formatCursor(cursor.deadline, cursor.id) }),
    };
  }
  async #get(row: AgentRunRow): Promise<AgentRunView> {
    const entries = await this.deps.store.entries(row);
    const lastModel = entries.filter((entry) => entry.kind === 'model').at(-1);
    const finishReason =
      row.status === 'completed' && lastModel?.finishReason != null
        ? lastModel.finishReason === 'tool-calls'
          ? 'max-steps'
          : lastModel.finishReason
        : undefined;
    const approvals = await this.deps.store.approvals(row.id);
    const pending = terminal(row) ? [] : approvals.filter((a) => a.status === 'pending');
    return {
      id: row.id,
      status: row.status,
      definition: row.definition,
      version: row.version,
      messages: json(messages(row, entries)) as readonly AgentRunJson[],
      pendingApprovals: pending.map(approvalView),
      uiMessages: uiMessages(row, entries, approvals),
      ...(row.error === null ? {} : { error: row.error }),
      ...(finishReason === undefined ? {} : { finishReason }),
    };
  }
  async decide(
    ctx: IRequestContext,
    runId: string,
    approvalId: string,
    decision: { approved: boolean; reason?: string },
  ): Promise<void> {
    // A decider passes canAccess or canDecide; anyone else sees the same 404
    // as a missing run, before any state- or permission-specific answer.
    const row = await this.#row(ctx, runId, false);
    if (!(await this.#mayAccessOrDecide(ctx, row))) throw this.#refusal(ctx);
    const definition = this.deps.definitions.get(row.definition);
    if (terminal(row)) throw new AgentRunStateError();
    if (!definition) throw new AgentRunDefinitionError();
    const approval = await decideApproval(
      this.deps.store,
      row,
      definition,
      this.#context(row),
      ctx,
      approvalId,
      decision,
      () => this.deps.runtime.now(),
      this.#decideAnswers,
    );
    // The decision is committed. Persisting its chunk and waking the run are
    // best effort from here: a lost race means another instance (or the
    // sweep's waiting scan) carries the run on, so the caller still succeeds.
    try {
      await this.#afterDecision(ctx, runId, approvalId, approval);
    } catch (error) {
      if (!(error instanceof AgentRunLeaseLostError)) throw error;
    }
  }
  async #afterDecision(
    ctx: IRequestContext,
    runId: string,
    approvalId: string,
    approval: { status: string; reason: string | null },
  ): Promise<void> {
    const chunk = {
      type: 'tool-approval-response' as const,
      approvalId,
      approved: approval.status === 'approved',
      ...(approval.reason === null ? {} : { reason: approval.reason }),
    };
    const local = this.active.get(runId);
    // A holder that is finishing has lost its lease; fall through and treat
    // the run as unheld rather than leave the wake to the sweep.
    const emitted = local
      ? await local.emit(chunk).then(
          () => true,
          (error: unknown) => {
            if (error instanceof AgentRunLeaseLostError) return false;
            throw error;
          },
        )
      : false;
    let row = await this.#row(ctx, runId, false);
    // A parked run has no runner. Briefly acquire its lease to persist the
    // decision chunk before releasing it; a concurrent decider's winner also
    // checks all pending rows before waking execution.
    if (!emitted && parked(row)) {
      const held = await this.deps.store.update(
        row.id,
        { status: 'waiting', leaseVersion: row.leaseVersion, leaseOwner: '' },
        {
          leaseVersion: row.leaseVersion + 1,
          leaseOwner: this.owner,
          leaseUntil: this.deps.runtime.now() + this.deps.options.leaseMs,
        },
      );
      if (held) {
        const lease = new Lease(
          held,
          this.deps.store,
          this.deps.runtime,
          this.deps.options.leaseMs,
        );
        const log = new ChunkLog(lease, this.deps.options);
        try {
          await log.restore();
          await log.emit(chunk);
          await log.flush();
          await lease.write({ leaseOwner: '', leaseUntil: 0 });
          row = lease.row;
        } finally {
          lease.stop();
          log.closeTimer();
        }
      }
    }
    if (
      parked(row) &&
      !(await this.deps.store.approvals(runId)).some((a) => a.status === 'pending')
    ) {
      const ready = await changeRun(
        this.deps.store,
        row,
        { status: 'ready', updatedAt: this.deps.runtime.now() },
        parked,
      );
      if (ready) await this.resume(ready, ctx);
    }
  }
  async cancel(ctx: IRequestContext, runId: string): Promise<void> {
    await this.#cancel(await this.#row(ctx, runId), ctx);
  }
  async cancelAs(
    identity: { readonly tenantId: string; readonly principalId: string | null },
    runId: string,
  ): Promise<void> {
    await this.#cancel(await this.#rowForIdentity(identity, runId));
  }
  async #cancel(row: AgentRunRow, ctx?: IRequestContext): Promise<void> {
    if (terminal(row)) throw new AgentRunStateError();
    const local = this.active.get(row.id);
    const flagged = await changeRun(
      this.deps.store,
      row,
      { cancelRequested: true, updatedAt: this.deps.runtime.now() },
      live,
    );
    if (!flagged) return;
    // A local holder that is still running observes the abort at once. One
    // that parked before the flag landed has released the run, so it is woken
    // below like any other parked run.
    local?.lease.controller.abort();
    if (local && !parked(flagged)) return;
    // A holder observes the flag at its next renewal. Only a parked run is
    // woken here, so a run another instance holds is never claimed twice.
    const ready = parked(flagged)
      ? await changeRun(this.deps.store, flagged, { status: 'ready' }, parked)
      : flagged;
    if (ready?.status === 'ready') await this.resume(ready, ctx);
  }
  async retry(ctx: IRequestContext, runId: string): Promise<void> {
    await this.#retry(await this.#row(ctx, runId), ctx);
  }
  async retryAs(
    identity: { readonly tenantId: string; readonly principalId: string | null },
    runId: string,
  ): Promise<void> {
    await this.#retry(await this.#rowForIdentity(identity, runId));
  }
  async #retry(row: AgentRunRow, ctx?: IRequestContext): Promise<void> {
    const now = this.deps.runtime.now();
    if (
      row.status !== 'failed' ||
      now + this.deps.options.maxClockSkewMs > row.updatedAt + this.deps.options.retentionMs
    )
      throw new AgentRunStateError();
    const updated = await this.deps.store.update(
      row.id,
      { status: 'failed', leaseVersion: row.leaseVersion },
      {
        status: 'ready',
        error: null,
        crashes: 0,
        toolTimeoutKey: '',
        toolTimeouts: 0,
        cancelRequested: false,
        leaseOwner: '',
        leaseUntil: 0,
        updatedAt: now,
      },
    );
    if (!updated) throw new AgentRunStateError();
    await this.resume(updated, ctx);
  }
  async sweep(): Promise<AgentRunSweepReport> {
    if (this.#sweeping) return { expired: 0, resumed: 0, purged: 0 };
    this.#sweeping = true;
    const recovered: Promise<void>[] = [];
    let report: AgentRunSweepReport;
    try {
      report = await sweep(
        this.deps.store,
        { ...this.deps.options, now: this.deps.runtime.now() },
        async (row) => {
          const resumed = await this.resume(row);
          const work = this.#running.get(row.id);
          if (resumed && work) recovered.push(work);
          return resumed;
        },
      );
    } finally {
      // Cleared once the scan ends and never again: clearing it later would
      // drop the guard of a sweep that started while this one waited.
      this.#sweeping = false;
      // A cron invocation must stay alive for the work it recovered, also
      // when a later step of the scan failed; the whole batch and the purge
      // are claimed before waiting on any of it. The next tick may sweep
      // again meanwhile.
      await Promise.allSettled(recovered);
    }
    return report;
  }
  /** Hand active runs back as ready and wait for work and claims to finish. @internal */
  async drain(): Promise<void> {
    this.#closed = true;
    for (const log of this.active.values())
      log.lease.controller.abort(new RunHandOver('Agent run handed over for shutdown.'));
    while (this.work.size > 0 || this.#claims.size > 0 || this.#approvalPending.size > 0)
      await Promise.allSettled([...this.work, ...this.#claims, ...this.#approvalPending]);
  }
  close(): void {
    this.#closed = true;
    for (const log of this.active.values()) {
      log.lease.stop(true);
      log.closeTimer();
    }
  }
}
