import type {
  AgentRunEntryRow,
  AgentRunPendingApproval,
  CallbackAnswers,
  IIdempotencyService,
  ILogger,
  IServiceRegistry,
} from '@setu-ts/common';
import { AgentRunLeaseLostError } from '@setu-ts/common';
import type { FinishReason } from 'ai';
import type { AgentRunContext, AgentRunDefinition } from '../definitions/define-agent-run.ts';
import type { AiRuntime } from '../runtime/ai-runtime.ts';
import type { Lease } from '../lease/lease.ts';
import { RunHandOver } from '../lease/lease.ts';
import type { ChunkLog } from '../log/chunk-log.ts';
import { asApproved, asDecidable, prepareApprovals } from '../approvals/approvals.ts';
import { calls, childId, json, messages, schemaOnly } from './messages.ts';
import { runTool, toolKey, ToolConflict } from './tool-runner.ts';
import { checkInputs } from './tool-input.ts';
import { CallTimeout, timed } from './timed.ts';
import { errorLabelWithStatus } from '../log/error-label.ts';

/** The tool's name when the definition has it: a name the model made up is not logged. */
function knownTool(definition: AgentRunDefinition | undefined, name: string | undefined): string {
  const tools = definition?.tools;
  return name !== undefined && tools !== undefined && Object.hasOwn(tools, name) ? name : 'unknown';
}

/** Internal crash seam; never exported from the package barrel. @internal */
export interface LoopHooks {
  readonly afterModelEntry?: (entry: AgentRunEntryRow) => Promise<void>;
  readonly afterToolEntry?: (entry: AgentRunEntryRow) => Promise<void>;
}
/** Drive SDK model calls and fenced, idempotent tools one persisted entry at a time. @internal */
export async function stepLoop(
  lease: Lease,
  log: ChunkLog,
  definition: AgentRunDefinition | undefined,
  deps: {
    ai: AiRuntime;
    idempotency?: IIdempotencyService;
    services: IServiceRegistry;
    logger?: ILogger;
    hooks?: LoopHooks;
    needsApprovalAnswers: CallbackAnswers;
    maxCrashes: number;
    /** How long a committed tool result is kept: longer than a failed run can be retried. */
    toolResultTtlMs: number;
    /** Invoked, not awaited, once per newly stored pending approval. */
    onApprovalPending?: (approval: AgentRunPendingApproval, run: AgentRunContext) => unknown;
  },
): Promise<void> {
  const context: AgentRunContext = {
    runId: lease.row.id,
    tenantId: lease.row.tenantId,
    principalId: lease.row.principalId,
    services: deps.services,
    signal: lease.controller.signal,
  };
  let activeToolKey: string | undefined;
  let activeToolName: string | undefined;
  try {
    await log.restore();
    if (
      !definition ||
      (definition.version !== lease.row.version &&
        !definition.compatibleVersions?.includes(lease.row.version))
    ) {
      deps.logger?.warn('Agent run failed.', {
        definition: lease.row.definition,
        error: 'version-incompatible',
      });
      await log.emit({ type: 'error', errorText: 'Agent run definition is incompatible.' });
      await log.flush();
      await lease.write({
        status: 'failed',
        error: 'version-incompatible',
        leaseOwner: '',
        leaseUntil: 0,
      });
      return;
    }
    await lease.renew();
    if (lease.row.crashes >= deps.maxCrashes) {
      deps.logger?.warn('Agent run failed.', {
        definition: lease.row.definition,
        error: 'crash-limit',
      });
      await log.emit({ type: 'error', errorText: 'Agent run stopped after repeated crashes.' });
      await log.flush();
      await lease.write({
        status: 'failed',
        error: 'crash-limit',
        leaseOwner: '',
        leaseUntil: 0,
      });
      return;
    }
    const entries = [...(await lease.store.entries(lease.row))];
    const lastModel = entries.filter((entry) => entry.kind === 'model').at(-1);
    if (!log.started) await log.emit({ type: 'start', messageId: lease.row.id });
    else if (
      lastModel?.stepChunkStart !== lease.row.stepChunkStart &&
      lease.row.chunkCount > lease.row.stepChunkStart
    )
      await log.emit({ type: 'reset-step' });
    while (true) {
      await lease.renew();
      const modelEntries = entries.filter((entry) => entry.kind === 'model');
      const modelEntry = modelEntries.at(-1);
      if (modelEntry) {
        const pendingCalls = calls(modelEntry).filter(
          (call) =>
            !entries.some(
              (entry) =>
                entry.seq > modelEntry.seq &&
                entry.kind === 'tool' &&
                entry.toolCallId === call.toolCallId,
            ),
        );
        if (pendingCalls.length > 0) {
          const checked = (await checkInputs(deps.ai, definition, pendingCalls, lease)).map(
            (call) => asDecidable(definition, call),
          );
          const approvals = await prepareApprovals(
            lease,
            log,
            definition,
            context,
            modelEntry,
            checked,
            deps.needsApprovalAnswers,
            messages(lease.row, entries),
            deps.onApprovalPending,
          );
          for (const checkedCall of checked) {
            const approval = approvals.find((row) => row.toolCallId === checkedCall.toolCallId);
            const call =
              approval === undefined ? checkedCall : asApproved(definition, checkedCall, approval);
            if (approval?.status === 'pending') continue;
            await lease.renew();
            if (approval && approval.decidedAt !== null)
              await log.emit({
                type: 'tool-approval-response',
                approvalId: approval.id,
                approved: approval.status === 'approved',
                ...(approval.reason === null ? {} : { reason: approval.reason }),
              });
            let output: unknown;
            if (approval?.status === 'denied' || approval?.status === 'expired') {
              output = {
                type: 'execution-denied',
                ...(approval.reason === null ? {} : { reason: approval.reason }),
              };
              await log.emit({ type: 'tool-output-denied', toolCallId: call.toolCallId });
            } else if (!call.ok) {
              deps.logger?.warn('Agent tool failed.', {
                definition: definition.name,
                tool: knownTool(definition, call.toolName),
                ...errorLabelWithStatus(call.cause),
              });
              output = { type: 'error-text', value: 'Agent tool failed.' };
              await log.emit({
                type: 'tool-output-error',
                toolCallId: call.toolCallId,
                errorText: 'Agent tool failed.',
              });
            } else {
              const key = await toolKey(
                lease.runtime,
                context.runId,
                modelEntry.seq,
                call.toolCallId,
              );
              activeToolKey = key;
              activeToolName = call.toolName;
              const result = await timed(lease, definition.timeouts?.toolMs, (signal) =>
                runTool(
                  {
                    ...(deps.idempotency === undefined ? {} : { idempotency: deps.idempotency }),
                    ttlMs: deps.toolResultTtlMs,
                  },
                  definition,
                  { ...context, signal },
                  key,
                  call,
                  messages(lease.row, entries),
                ),
              );
              activeToolKey = undefined;
              activeToolName = undefined;
              if (result.error) {
                // Value-free: the error class and status hint, never its
                // message, the input or an id. The stored result is unchanged.
                deps.logger?.warn('Agent tool failed.', {
                  definition: definition.name,
                  tool: knownTool(definition, call.toolName),
                  ...errorLabelWithStatus(result.cause),
                });
              }
              output = result.error
                ? { type: 'error-text', value: result.output }
                : { type: 'json', value: result.output };
              await log.emit(
                result.error
                  ? {
                      type: 'tool-output-error',
                      toolCallId: call.toolCallId,
                      errorText: 'Agent tool failed.',
                    }
                  : {
                      type: 'tool-output-available',
                      toolCallId: call.toolCallId,
                      output: result.output,
                    },
              );
            }
            const entry: AgentRunEntryRow = {
              id: childId(lease.row.id, lease.row.entryCount),
              runId: lease.row.id,
              tenantId: lease.row.tenantId,
              seq: lease.row.entryCount,
              kind: 'tool',
              messages: [
                json({
                  role: 'tool',
                  content: [
                    {
                      type: 'tool-result',
                      toolCallId: call.toolCallId,
                      toolName: call.toolName,
                      output,
                    },
                  ],
                }),
              ],
              finishReason: null,
              usage: null,
              toolCallId: call.toolCallId,

              stepChunkStart: null,
            };
            // Store the call's chunks before committing its entry: once the
            // entry commits, no holder emits them again, so a crash in between
            // must find them already in the log. The reverse crash replays the
            // call's stored result and emits its output a second time.
            await log.flush();
            await lease.serial(async () => {
              lease.row = await lease.store.appendEntry(lease.row, entry);
            });
            if (lease.row.crashes !== 0) await lease.write({ crashes: 0 });
            entries.push(entry);
            await deps.hooks?.afterToolEntry?.(entry);
          }
          await log.flush();
          if (approvals.some((row) => row.status === 'pending')) {
            await lease.write({ status: 'waiting', leaseOwner: '', leaseUntil: 0 });
            // A decision or a cancel may have raced the pending snapshot. Check
            // after publishing waiting, so either this holder's run is woken
            // here or the decider (or canceller) finds it released and parked.
            if (
              lease.row.cancelRequested ||
              !(await lease.store.approvals(lease.row.id)).some((row) => row.status === 'pending')
            ) {
              await lease.write({ status: 'ready' });
            }
            return;
          }
        }
        if (
          modelEntry.finishReason !== 'tool-calls' ||
          modelEntries.length >= (definition.maxSteps ?? 20)
        ) {
          await log.emit({
            type: 'finish',
            ...(modelEntry.finishReason === null
              ? {}
              : { finishReason: modelEntry.finishReason as FinishReason }),
          });
          await log.flush();
          await lease.write({ status: 'completed', leaseOwner: '', leaseUntil: 0 });
          return;
        }
      }
      await log.flush();
      await lease.write({ stepChunkStart: lease.row.chunkCount });
      await lease.renew();
      const result = await timed(lease, definition.timeouts?.modelMs, async (signal) => {
        const model = await definition.model({ ...context, signal });
        // The deadline may have passed while the model was being chosen.
        signal.throwIfAborted();
        const generation = deps.ai.model({
          model,
          messages: messages(lease.row, entries),
          // The SDK checks a call's input itself while the model answers.
          tools: schemaOnly(definition.tools ?? {}, deps.ai, (check) =>
            timed(lease, definition.timeouts?.toolMs, check),
          ),
          maxOutputTokens: definition.maxOutputTokens,
          abortSignal: signal,
          ...(definition.system === undefined ? {} : { system: definition.system }),
        });
        const reader = generation.chunks.getReader();
        try {
          while (true) {
            const next = await reader.read();
            if (next.done) break;
            if (next.value.type === 'error')
              throw generation.failure() ?? new Error('Agent model call failed.');
            if (next.value.type === 'abort') throw new Error('Agent model call aborted.');
            if (next.value.type !== 'tool-input-delta' && next.value.type !== 'tool-input-start')
              await log.emit(next.value);
          }
        } finally {
          reader.releaseLock();
        }
        return generation.result();
      });
      const entry: AgentRunEntryRow = {
        id: childId(lease.row.id, lease.row.entryCount),
        runId: lease.row.id,
        tenantId: lease.row.tenantId,
        seq: lease.row.entryCount,
        kind: 'model',
        messages: result.messages.map(json),
        finishReason: result.finishReason,
        usage: json(result.usage),
        toolCallId: null,

        stepChunkStart: lease.row.stepChunkStart,
      };
      // The step's chunks first, then its entry (see the tool entry above): a
      // crash before the entry commits retries the model call behind a
      // `reset-step`, which discards the stored partial step.
      await log.flush();
      await lease.serial(async () => {
        lease.row = await lease.store.appendEntry(lease.row, entry);
      });
      if (lease.row.crashes !== 0) await lease.write({ crashes: 0 });
      entries.push(entry);
      await deps.hooks?.afterModelEntry?.(entry);
    }
  } catch (error) {
    const key = activeToolKey;
    const toolName = activeToolName;
    // With a tool deadline, a conflict means another transaction still holds
    // this call (usually a timed-out attempt): count it as an attempt, or one
    // that never settles would keep the run running forever. Not keyed on the
    // stored timeout key, which a failed timeout write leaves unset.
    const stillOpen =
      error instanceof ToolConflict &&
      key !== undefined &&
      definition?.timeouts?.toolMs !== undefined;
    if (error instanceof AgentRunLeaseLostError || lease.lost) return;
    if (error instanceof ToolConflict && !stillOpen) {
      await lease.write({ leaseOwner: '' });
      return;
    }
    if (error instanceof RunHandOver || lease.controller.signal.reason instanceof RunHandOver) {
      await log.flush();
      if (toolName !== undefined && definition?.transactionalTools?.includes(toolName))
        await lease.write({ leaseOwner: '' });
      else await lease.write({ status: 'ready', leaseOwner: '', leaseUntil: 0 });
      return;
    }
    const cancelled = lease.controller.signal.aborted;
    const toolTimeout =
      !cancelled && key !== undefined && (error instanceof CallTimeout || stillOpen);
    const attempts = lease.row.toolTimeoutKey === key ? lease.row.toolTimeouts + 1 : 1;
    const timeoutData = toolTimeout
      ? {
          toolTimeoutKey: key,
          toolTimeouts: attempts,
        }
      : {};
    if (toolTimeout) {
      const limit = definition?.timeouts?.toolAttempts ?? 3;
      deps.logger?.warn('Agent tool timed out.', {
        definition: definition?.name ?? '',
        tool: knownTool(definition, toolName),
        attempt: attempts,
        limit,
      });
      if (attempts < limit) {
        await lease.write({ ...timeoutData, leaseOwner: '' });
        await log.flush();
        // Retain the lease: stop renewal like a crash, allowing the transaction
        // to settle before the sweep claims the run after expiry plus skew.
        return;
      }
    } else if (!cancelled) {
      // Value-free: the error class and status hint, never its message, inputs
      // or ids (plan §8a O6); the SDK's own onError log is suppressed.
      deps.logger?.warn('Agent run failed.', {
        definition: definition?.name ?? '',
        ...errorLabelWithStatus(error),
      });
    }
    await log.emit(
      cancelled ? { type: 'abort' } : { type: 'error', errorText: 'Agent run failed.' },
    );
    await log.flush();
    await lease.write({
      status: cancelled ? 'cancelled' : 'failed',
      error: cancelled ? null : toolTimeout ? 'tool-timeout' : 'execution-failed',
      ...timeoutData,
      leaseOwner: '',
      leaseUntil: 0,
    });
  } finally {
    lease.stop(true);
    log.closeTimer();
  }
}
