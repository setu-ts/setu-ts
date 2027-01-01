import { tool } from 'ai';
import { z } from 'zod';
import { CAPABILITIES } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';
import { defineAgentRun } from '@setu-ts/agent-runs-plugin';
import type { AgentRunDefinition } from '@setu-ts/agent-runs-plugin';
import type { IDatabaseService, IUnitOfWork } from '@setu-ts/database-plugin';
import { SUPPORT_MODEL } from '../../plugins/support-model.plugin.ts';
import type { ISupportModelService } from '../../plugins/support-model.plugin.ts';
import { APPROVERS, ownOrder, refundOrder, summarize } from './support.orders.ts';
import type { Order, OrderRepositories, Refund } from './support.orders.ts';

/** The definition name runs are started with and stored under. */
export const SUPPORT_AGENT = 'support';

/** The largest number of model calls one run may make. */
export const MAX_STEPS = 8;

/** The output-token limit every model call is made with. */
export const MAX_OUTPUT_TOKENS = 1024;

// Server-owned context, never model-settable input. A lookup reads through
// the ordinary database service; a refund runs in its transaction, with the
// call's idempotency key, the run it belongs to and the customer who started
// it. The tools act only on that customer's orders.
const lookupContext = z.object({
  ownerId: z.string().nullable(),
  database: z.custom<IDatabaseService>(
    (value) => typeof value === 'object' && value !== null && 'getRepository' in value,
  ),
});
type LookupContext = z.infer<typeof lookupContext>;

const refundContext = z.object({
  ownerId: z.string().nullable(),
  unitOfWork: z.custom<IUnitOfWork>(
    (value) => typeof value === 'object' && value !== null && 'getRepository' in value,
  ),
  idempotencyKey: z.string(),
  runId: z.string(),
  now: z.number(),
});
type RefundContext = z.infer<typeof refundContext>;

function repositoriesFromDatabase(context: LookupContext): OrderRepositories {
  return {
    orders: context.database.getRepository<Order>('Order'),
    refunds: context.database.getRepository<Refund>('Refund'),
  };
}

function repositoriesFromUnitOfWork(context: RefundContext): OrderRepositories {
  return {
    orders: context.unitOfWork.getRepository<Order>('Order'),
    refunds: context.unitOfWork.getRepository<Refund>('Refund'),
  };
}

/** Reads an order and what has already been refunded. Runs without approval. */
export const lookupOrder = tool({
  description:
    'Look up an order by id, with the amount already refunded and what is left to refund. Amounts are in cents.',
  inputSchema: z.object({ orderId: z.string().min(1).max(32) }),
  contextSchema: lookupContext,
  execute: async ({ orderId }, { context }) => {
    const repos = repositoriesFromDatabase(context);
    const order = await ownOrder(repos, context.ownerId, orderId);
    return order
      ? (await summarize(repos, order)).summary
      : { error: 'No such order on your account.' };
  },
});

/**
 * Refunds part or all of an order. Always needs a person's approval first, and
 * writes its row through the run's unit of work: the refund commits with the
 * tool's idempotency record, so a resumed run never refunds twice.
 */
export const issueRefund = tool({
  description:
    'Refund an order. A support lead must approve it. amountCents must not exceed what is left to refund.',
  inputSchema: z.object({
    orderId: z.string().min(1).max(32),
    amountCents: z.number().int().positive(),
    reason: z.string().min(1).max(200),
  }),
  contextSchema: refundContext,
  execute: async ({ orderId, amountCents, reason }, { context }) => {
    const result = await refundOrder(repositoriesFromUnitOfWork(context), context.ownerId, {
      orderId,
      amountCents,
      reason,
      runId: context.runId,
      callKey: context.idempotencyKey,
      createdAt: context.now,
    });
    if (result === 'no-such-order') return { error: 'No such order on your account.' };
    if (result === 'too-much')
      return { error: 'That is more than is left to refund on this order.' };
    // The order's new totals, so the model reports them instead of working
    // them out (a model's arithmetic is not to be trusted with money).
    return { refundCents: amountCents, ...result };
  },
});

/** The support agent: look a customer's order up, then refund it once a support lead approves. */
export function supportAgent(): AgentRunDefinition {
  return defineAgentRun({
    name: SUPPORT_AGENT,
    version: '1',
    // Resolved per model call, so a resumed run uses whichever model the
    // serving process has, and tests can replace the capability.
    model: (run) => run.services.get<ISupportModelService>(SUPPORT_MODEL).model,
    system:
      'You are a support agent for an online shop, talking to a signed-in customer. ' +
      'You can only see and refund orders on their account. Look an order up before refunding it. ' +
      'Refund only what the customer asks for, and never more than is left on the order. ' +
      'Amounts are in cents; show them to the customer in dollars. Be brief. ' +
      'Answer in plain text: no Markdown, no asterisks or headings.',
    tools: { lookupOrder, issueRefund },
    // Only the refund runs in a transaction, so only its context carries a
    // unit of work; a lookup reads through the ordinary database service.
    transactionalTools: ['issueRefund'],
    toolsContext: (run, call) =>
      call.toolName === 'issueRefund'
        ? {
            issueRefund: {
              unitOfWork: call.unitOfWork as IUnitOfWork,
              idempotencyKey: call.idempotencyKey,
              runId: run.runId,
              ownerId: run.principalId,
              // Time comes from the runtime services, like every other clock read.
              now: run.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME).now(),
            } satisfies RefundContext,
          }
        : {
            lookupOrder: {
              ownerId: run.principalId,
              database: run.services.get<IDatabaseService>(CAPABILITIES.DATABASE),
            } satisfies LookupContext,
          },
    // A customer asks; a support lead decides. The default would let the
    // customer who started the run approve their own refund.
    approval: {
      tools: { issueRefund: true },
      canDecide: (principal) => principal !== undefined && APPROVERS.includes(principal.id),
    },
    // The customer who started the run, and the leads who must review it.
    canAccess: (principal, run) =>
      principal !== undefined &&
      (principal.id === run.principalId || APPROVERS.includes(principal.id)),
    maxSteps: MAX_STEPS,
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    // A provider that stops answering would otherwise hold the run (renewing
    // its lease) until someone cancels it; a timed-out model call fails the
    // run. Tool timeouts now recover through the sweep, but a timed-out
    // transaction still open when the run fails can commit afterwards. The refund's short
    // database write therefore has no `toolMs`; only the model call is bounded.
    timeouts: { modelMs: 120_000 },
  });
}
