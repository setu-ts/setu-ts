import {
  AgentRunApprovalError,
  AgentRunLeaseLostError,
  authenticationFailureInit,
  usablePrincipal,
  withHttpStatusHint,
} from '@setu-ts/common';
import type { CallbackAnswers } from '@setu-ts/common';
import type {
  AgentRunApprovalRow,
  AgentRunApprovalView,
  AgentRunEntryRow,
  AgentRunJson,
  AgentRunPendingApproval,
  AgentRunRow,
  IAgentRunStore,
  IRequestContext,
} from '@setu-ts/common';
import type {
  AgentRunContext,
  AgentRunDefinition,
  AgentRunToolCall,
} from '../definitions/define-agent-run.ts';
import type { Lease } from '../lease/lease.ts';
import type { ChunkLog } from '../log/chunk-log.ts';
import type { ModelMessage } from 'ai';
import { json } from '../loop/messages.ts';
import { timed } from '../loop/timed.ts';
import type { CheckedCall } from '../loop/tool-input.ts';
import { UnitOfWorkUnavailableError } from '../loop/unit-of-work-unavailable.ts';
import { buildToolContext, toolKey } from '../loop/tool-runner.ts';

/** What a person who may see or decide an approval gets of its row. @internal */
export function approvalView(row: AgentRunApprovalRow): AgentRunApprovalView {
  return {
    id: row.id,
    runId: row.runId,
    toolCallId: row.toolCallId,
    toolName: row.toolName,
    input: row.input,
    status: row.status,
    deadline: row.deadline,
  };
}
/** The input an approval shows: the value the tool's schema produced, as JSON. */
function inputOf(call: CheckedCall & { readonly ok: true }): AgentRunJson {
  try {
    return json(call.value);
  } catch {
    return call.input;
  }
}
/** Whether two JSON values are equal; a store may return object keys in another order. */
function sameJson(a: AgentRunJson, b: AgentRunJson): boolean {
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Readonly<Record<string, AgentRunJson>>;
  const right = b as Readonly<Record<string, AgentRunJson>>;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && sameJson(left[key]!, right[key]!))
  );
}
/** The tool's schema gave another value than the one a person or a policy saw. @internal */
export class ApprovedInputChangedError extends Error {
  override readonly name = 'ApprovedInputChangedError';
}
/** A call needs a decision, but its value cannot be shown completely. @internal */
export class ApprovalInputNotPlainError extends Error {
  override readonly name = 'ApprovalInputNotPlainError';
}
/** Whether the prototype is `Array.prototype` or `Date.prototype` itself, of any realm. */
function isBuiltIn(value: object): boolean {
  const above = Object.getPrototypeOf(Object.getPrototypeOf(value)) as object | null;
  return above !== null && Object.getPrototypeOf(above) === null;
}
/**
 * Whether JSON shows this value completely: text, finite numbers, booleans,
 * `null`, valid dates, and lists and plain objects of these. A property may be
 * `undefined`, because JSON leaves it out. Anything JSON or the stored copy would
 * hide is refused.
 * @internal
 */
export function isPlainInput(value: unknown, parents: readonly object[] = []): boolean {
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'string') return isStorableText(value);
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object' || parents.includes(value)) return false;
  let keys = Reflect.ownKeys(value);
  if (value instanceof Date)
    return isBuiltIn(value) && keys.length === 0 && !Number.isNaN(value.getTime());
  const list = Array.isArray(value);
  if (list) {
    // Its items and `length`, and nothing else.
    if (!isBuiltIn(value) || keys.length !== value.length + 1) return false;
    keys = Array.from(value.keys(), String);
  } else {
    // `isPrototypeOf` names `Object.prototype`, also one from another realm.
    const prototype = Object.getPrototypeOf(value) as object | null;
    if (prototype !== null && !Object.hasOwn(prototype, 'isPrototypeOf')) return false;
  }
  return keys.every((key) => {
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key === 'symbol' || !isStorableText(key)) return false;
    if (!property?.enumerable || !('value' in property)) return false;
    return (
      (!list && property.value === undefined) || isPlainInput(property.value, [...parents, value])
    );
  });
}
/** Whether a store keeps this text unchanged: no U+0000 and no lone surrogate, as `json` removes. */
function isStorableText(text: string): boolean {
  return !text.includes('\0') && !/\p{Surrogate}/u.test(text);
}
/** Whether a person or a function decides about this tool's calls. */
function needsDecision(definition: AgentRunDefinition, toolName: string): boolean {
  const own = <T>(record: Readonly<Record<string, T>> | undefined): T | undefined =>
    record !== undefined && Object.hasOwn(record, toolName) ? record[toolName] : undefined;
  const policy = own(definition.approval?.tools) ?? own(definition.tools)?.needsApproval;
  return policy === true || typeof policy === 'function';
}
/** The same call, failed for `cause`. */
function failed(call: CheckedCall, cause: Error): CheckedCall {
  const { toolCallId, toolName, input } = call;
  return { toolCallId, toolName, input, ok: false, cause };
}
/**
 * Refuse a call that needs a decision when nobody could be shown its value.
 * @internal
 */
export function asDecidable(definition: AgentRunDefinition, call: CheckedCall): CheckedCall {
  return call.ok && needsDecision(definition, call.toolName) && !isPlainInput(call.value)
    ? failed(call, new ApprovalInputNotPlainError())
    : call;
}
/**
 * Refuse a call whose value is no longer the one that a person or a policy
 * function decided on. A tool without either keeps running with a new value.
 * @internal
 */
export function asApproved(
  definition: AgentRunDefinition,
  call: CheckedCall,
  approval: AgentRunApprovalRow,
): CheckedCall {
  const decided = approval.decidedAt !== null || needsDecision(definition, call.toolName);
  if (!call.ok || !decided) return call;
  return isPlainInput(call.value) && sameJson(inputOf(call), approval.input)
    ? call
    : failed(call, new ApprovedInputChangedError());
}
/** Persist policy outcomes before executing any call from this entry. @internal */
export async function prepareApprovals(
  lease: Lease,
  log: ChunkLog,
  definition: AgentRunDefinition,
  context: AgentRunContext,
  entry: AgentRunEntryRow,
  checked: readonly CheckedCall[],
  answers: CallbackAnswers,
  history: ModelMessage[],
  onApprovalPending?: (approval: AgentRunPendingApproval, run: AgentRunContext) => unknown,
): Promise<readonly AgentRunApprovalRow[]> {
  let rows = await lease.store.approvals(lease.row.id);
  for (const call of checked) {
    if (!call.ok) continue;
    if (rows.some((row) => row.toolCallId === call.toolCallId && row.seq === entry.seq)) continue;
    // Own properties only: a model-chosen name like `constructor` is no policy.
    const policies = definition.approval?.tools;
    let needsApproval: boolean;
    if (policies && Object.hasOwn(policies, call.toolName)) {
      const policy = policies[call.toolName]!;
      needsApproval =
        policy === true ||
        (typeof policy === 'function' &&
          answers.yesNo(
            await timed(lease, definition.timeouts?.toolMs, (signal) =>
              Promise.resolve(policy(call.value, { ...context, signal })),
            ),
            true,
          ));
    } else {
      const tools = definition.tools;
      const tool = tools && Object.hasOwn(tools, call.toolName) ? tools[call.toolName] : undefined;
      const own = tool?.needsApproval;
      if (own === undefined || typeof own === 'boolean') {
        needsApproval = own ?? false;
      } else {
        needsApproval = answers.yesNo(
          await timed(lease, definition.timeouts?.toolMs, async (signal) => {
            const run: AgentRunContext = { ...context, signal };
            let readUnitOfWork = false;
            const approvalCall: AgentRunToolCall = {
              toolCallId: call.toolCallId,
              toolName: call.toolName,
              idempotencyKey: await toolKey(
                lease.runtime,
                context.runId,
                entry.seq,
                call.toolCallId,
              ),
              get unitOfWork(): unknown {
                if (!definition.transactionalTools?.includes(call.toolName))
                  throw new UnitOfWorkUnavailableError(call.toolName, definition.name);
                readUnitOfWork = true;
                throw new Error(
                  "agent-runs-plugin: 'call.unitOfWork' is not available while an approval is decided.",
                );
              },
            };
            let built: unknown;
            try {
              // A function `own` comes only from a tool, so `tool` is present here.
              built = await buildToolContext(definition, tool!, run, approvalCall);
            } catch (error) {
              // No transaction is open yet, so a context that needs one is not available.
              if (!readUnitOfWork) throw error;
            }
            return await own(call.value, {
              toolCallId: call.toolCallId,
              messages: history,
              context: built,
            });
          }),
          true,
        );
      }
    }
    const row: AgentRunApprovalRow = {
      id: `${entry.id}.${encodeURIComponent(call.toolCallId)}`,
      runId: lease.row.id,
      tenantId: lease.row.tenantId,
      seq: entry.seq,
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      input: inputOf(call),
      status: needsApproval ? 'pending' : 'approved',
      deadline: lease.runtime.now() + (definition.approval?.timeoutMs ?? 86_400_000),
      decidedBy: null,
      decidedAt: null,
      reason: null,
    };
    await lease.serial(async () => {
      lease.row = await lease.store.createApproval(lease.row, row);
    });
    rows = [...rows, row];
    if (needsApproval) {
      await log.emit({
        type: 'tool-approval-request',
        approvalId: row.id,
        toolCallId: call.toolCallId,
      });
      if (onApprovalPending !== undefined) {
        // Stored and emitted: report the pending approval without holding
        // the loop. The run handed to the callback gets a signal that is
        // never aborted, unlike the holder's own signal.
        void onApprovalPending(
          {
            ...approvalView(row),
            definition: definition.name,
            principalId: lease.row.principalId,
          },
          {
            runId: context.runId,
            tenantId: context.tenantId,
            principalId: context.principalId,
            services: context.services,
            signal: new AbortController().signal,
          },
        );
      }
    }
  }
  return rows.filter((row) => row.seq === entry.seq);
}
/** Longest decision reason accepted; it is stored, streamed and shown to the model. @internal */
export const MAX_REASON_LENGTH = 1024;
/**
 * The refusal for a request whose caller nobody could identify, with its `503` or
 * `500` hint; `undefined` when the request has a user or simply has no credential.
 * @internal
 */
export function unidentifiedCaller(ctx: IRequestContext): Error | undefined {
  if (ctx.request.user !== undefined && ctx.request.user !== null) return undefined;
  const failure = authenticationFailureInit(ctx);
  if (failure === undefined) return undefined;
  return withHttpStatusHint(
    new Error('agent-runs-plugin: the caller could not be authenticated.'),
    failure,
  );
}
/**
 * The id a run or a decision is recorded for: the user's, or `null` without one.
 * @throws {TypeError} For a user without a usable id: recorded as `null`, the run
 *   would be readable by the whole tenant
 * @throws {Error} With a `503` or `500` hint when nobody could tell who the caller
 *   is, for the same reason
 * @internal
 */
export function principalIdOf(ctx: IRequestContext): string | null {
  const unidentified = unidentifiedCaller(ctx);
  if (unidentified !== undefined) throw unidentified;
  const user = ctx.request.user;
  if (user === undefined || user === null) return null;
  const usable = usablePrincipal(user);
  if (usable === undefined)
    throw new TypeError(
      "agent-runs-plugin: ctx.request.user has no usable 'id'; it must be a non-empty string.",
    );
  return usable.id;
}
/** Whether the request's principal may decide this run's approvals. @internal */
export async function mayDecide(
  definition: AgentRunDefinition,
  run: AgentRunRow,
  context: AgentRunContext,
  ctx: IRequestContext,
  answers: CallbackAnswers,
): Promise<boolean> {
  if (!definition.approval?.canDecide)
    return run.principalId !== null && ctx.request.user?.id === run.principalId;
  const answer: unknown = await definition.approval.canDecide(ctx.request.user, context);
  return answers.yesNo(answer, false);
}
/** Authorize using server identity, then single-use CAS. @internal */
export async function decideApproval(
  store: IAgentRunStore,
  run: AgentRunRow,
  definition: AgentRunDefinition,
  context: AgentRunContext,
  ctx: IRequestContext,
  id: string,
  decision: { approved: boolean; reason?: string },
  clock: () => number,
  answers: CallbackAnswers,
): Promise<AgentRunApprovalRow> {
  const decidedBy = principalIdOf(ctx);
  if (!(await mayDecide(definition, run, context, ctx, answers)))
    throw new AgentRunApprovalError(403);
  if (
    !decision ||
    typeof decision !== 'object' ||
    typeof decision.approved !== 'boolean' ||
    (decision.reason !== undefined &&
      (typeof decision.reason !== 'string' || decision.reason.length > MAX_REASON_LENGTH))
  )
    throw new AgentRunApprovalError(400);
  const row = (await store.approvals(run.id)).find((row) => row.id === id);
  // Read after the policy and the store have answered: either may outlast the deadline.
  const now = clock();
  if (!row || row.runId !== run.id) throw new AgentRunApprovalError(409, 'unknown');
  if (row.status !== 'pending') throw new AgentRunApprovalError(409, 'decided');
  if (row.deadline < now) throw new AgentRunApprovalError(409, 'expired');
  const decided = await store.decide(id, {
    status: decision.approved ? 'approved' : 'denied',
    decidedBy,
    decidedAt: now,
    reason: decision.reason ?? null,
  });
  if (!decided) {
    const fresh = (await store.approvals(run.id)).find((row) => row.id === id);
    if (fresh && fresh.status !== 'pending') throw new AgentRunApprovalError(409, 'decided');
    throw new AgentRunApprovalError();
  }
  return decided;
}
/**
 * Apply an unheld status/flag write by compare-and-set, re-reading after a lost
 * race. The write is re-applied only while `expect` still holds for the fresh
 * row, so a wake never lands on a run another instance has claimed since.
 * @returns The updated row, or null when the run no longer matches `expect`
 * @internal
 */
export async function changeRun(
  store: IAgentRunStore,
  run: AgentRunRow,
  data: Partial<AgentRunRow>,
  expect: (row: AgentRunRow) => boolean,
): Promise<AgentRunRow | null> {
  let current = run;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!expect(current)) return null;
    const updated = await store.update(
      current.id,
      { status: current.status, leaseVersion: current.leaseVersion },
      data,
    );
    if (updated) return updated;
    const fresh = await store.get(current.id);
    if (!fresh) return null;
    current = fresh;
  }
  throw new AgentRunLeaseLostError();
}
/** A parked run that nobody holds; the only state a decision or expiry may wake. @internal */
export function parked(row: AgentRunRow): boolean {
  return row.status === 'waiting' && row.leaseOwner === '';
}
/** A run that has not reached a terminal state. @internal */
export function live(row: AgentRunRow): boolean {
  return row.status !== 'completed' && row.status !== 'failed' && row.status !== 'cancelled';
}
