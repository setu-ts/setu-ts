import { describe, it, expect, vi } from 'vitest';
import { harness, definition, MESSAGES } from '../fixtures/harness.ts';
import { AUTHENTICATION_FAILURE_STATE_KEY, httpStatusHintOf } from '@setu-ts/common';
import { principalIdOf } from '../../src/approvals/approvals.ts';
import type { IAgentRunStore } from '@setu-ts/common';

/** Puts a run nobody owns into the store, waiting for the approval `a`. */
async function storeOpenRun(store: IAgentRunStore, deadline: number): Promise<void> {
  const run = {
    id: 'open',
    tenantId: 'tenant',
    principalId: null,
    definition: 'demo',
    version: '1',
    status: 'waiting' as const,
    input: [],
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
    createdAt: 0,
    updatedAt: 0,
  };
  await store.create(run);
  await store.createApproval(run, {
    id: 'a',
    runId: 'open',
    tenantId: 'tenant',
    seq: 0,
    toolCallId: 'c',
    toolName: 't',
    input: {},
    status: 'pending',
    deadline,
    decidedBy: null,
    decidedAt: null,
    reason: null,
  });
}
describe('tenant isolation', () => {
  it('V12-137 preserves request access rules for explicitly started runs', async () => {
    const h = await harness();
    try {
      const { runId } = await h.service.startAs({ tenantId: 't1', principalId: 'u1' }, 'demo', {
        messages: MESSAGES,
      });
      await h.settle();
      expect((await h.service.get(h.ctx('t1', 'u1'), runId)).status).toBe('completed');
      await h.service.respond(h.ctx('t1', 'u1'), runId);
      for (const context of [h.ctx('t2', 'u1'), h.ctx('t1', 'other')]) {
        await expect(h.service.get(context, runId)).rejects.toMatchObject({
          name: 'AgentRunNotFoundError',
        });
        await expect(h.service.respond(context, runId)).rejects.toMatchObject({
          name: 'AgentRunNotFoundError',
        });
      }
    } finally {
      await h.close();
    }
  });
  it('returns identical 404s for missing and cross-tenant actions', async () => {
    const h = await harness();
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await h.settle();
      for (const id of [runId, 'missing'])
        for (const call of [
          () => h.service.get(h.ctx('other'), id),
          () => h.service.respond(h.ctx('other'), id),
          () => h.service.cancel(h.ctx('other'), id),
          () => h.service.decide(h.ctx('other'), id, 'approval', { approved: true }),
        ])
          await expect(call()).rejects.toMatchObject({
            name: 'AgentRunNotFoundError',
            message: 'Agent run not found.',
          });
      const noTenant = await h.service.start(h.ctx('', ''), 'demo', { messages: MESSAGES });
      await h.settle();
      expect((await h.service.get(h.ctx('', ''), noTenant.runId)).status).toBe('completed');
      await expect(h.service.get(h.ctx(), noTenant.runId)).rejects.toThrow();
    } finally {
      await h.close();
    }
  });
  it('limits reads, streams and cancels to the starting principal unless canAccess widens it', async () => {
    const h = await harness();
    try {
      const { runId } = await h.service.start(h.ctx('tenant', 'owner'), 'demo', {
        messages: MESSAGES,
      });
      await h.settle();
      expect((await h.service.get(h.ctx('tenant', 'owner'), runId)).status).toBe('completed');
      for (const call of [
        () => h.service.get(h.ctx('tenant', 'colleague'), runId),
        () => h.service.respond(h.ctx('tenant', 'colleague'), runId),
        () => h.service.cancel(h.ctx('tenant', 'colleague'), runId),
        () => h.service.get(h.ctx('tenant', ''), runId),
      ])
        await expect(call()).rejects.toMatchObject({ name: 'AgentRunNotFoundError' });
      // A run started without a principal is open to its tenant.
      const shared = await h.service.start(h.ctx('tenant', ''), 'demo', { messages: MESSAGES });
      await h.settle();
      expect((await h.service.get(h.ctx('tenant', 'anyone'), shared.runId)).status).toBe(
        'completed',
      );
    } finally {
      await h.close();
    }
    const seen: unknown[] = [];
    const open = await harness(
      definition({
        canAccess: (principal, run) => {
          seen.push([principal?.id, run.principalId]);
          return principal?.id === 'auditor';
        },
      }),
    );
    try {
      const { runId } = await open.service.start(open.ctx('tenant', 'owner'), 'demo', {
        messages: MESSAGES,
      });
      await open.settle();
      expect((await open.service.get(open.ctx('tenant', 'auditor'), runId)).status).toBe(
        'completed',
      );
      await expect(open.service.get(open.ctx('tenant', 'owner'), runId)).rejects.toMatchObject({
        name: 'AgentRunNotFoundError',
      });
      expect(seen).toContainEqual(['auditor', 'owner']);
    } finally {
      await open.close();
    }
  });
});

describe('a request user without a usable id', () => {
  it('starts and decides nothing', async () => {
    const h = await harness(definition({ approval: { tools: {}, canDecide: () => true } }));
    try {
      await storeOpenRun(h.store, h.runtime.now() + 1000);
      const create = vi.spyOn(h.store, 'create');
      const decide = vi.spyOn(h.store, 'decide');
      for (const id of ['', 42, null, undefined]) {
        const ctx = h.ctx();
        Object.defineProperty(ctx.request, 'user', { value: { id } });
        await expect(h.service.start(ctx, 'demo', { messages: MESSAGES })).rejects.toThrow(
          TypeError,
        );
        await expect(h.service.decide(ctx, 'open', 'a', { approved: true })).rejects.toThrow(
          TypeError,
        );
        expect(() => principalIdOf(ctx)).toThrow("no usable 'id'");
      }
      expect(decide).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(principalIdOf(h.ctx('tenant', ''))).toBeNull();
      expect(principalIdOf(h.ctx('tenant', 'user'))).toBe('user');
    } finally {
      await h.close();
    }
  });
});

describe('a caller nobody could identify', () => {
  it('starts and decides nothing, and is answered 503', async () => {
    const h = await harness(definition({ approval: { tools: {}, canDecide: () => true } }));
    try {
      await storeOpenRun(h.store, h.runtime.now() + 1000);
      const create = vi.spyOn(h.store, 'create');
      const decide = vi.spyOn(h.store, 'decide');
      const ctx = h.ctx('tenant', '');
      ctx.state.set(AUTHENTICATION_FAILURE_STATE_KEY, 'unavailable');
      for (const call of [
        () => h.service.start(ctx, 'demo', { messages: MESSAGES }),
        () => h.service.decide(ctx, 'open', 'a', { approved: true }),
      ])
        expect(httpStatusHintOf(await call().catch((e: unknown) => e))?.status).toBe(503);
      expect(create).not.toHaveBeenCalled();
      expect(decide).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });

  it('gets the same 503 for a run with an owner and for a run that does not exist', async () => {
    const h = await harness();
    try {
      const { runId } = await h.service.start(h.ctx('tenant', 'owner'), 'demo', {
        messages: MESSAGES,
      });
      await h.settle();
      const ctx = h.ctx('tenant', '');
      ctx.state.set(AUTHENTICATION_FAILURE_STATE_KEY, 'unavailable');
      for (const id of [runId, 'missing'])
        for (const call of [
          () => h.service.get(ctx, id),
          () => h.service.respond(ctx, id),
          () => h.service.cancel(ctx, id),
          () => h.service.decide(ctx, id, 'a', { approved: true }),
        ]) {
          const error = await call().catch((e: unknown) => e);
          expect(httpStatusHintOf(error)?.status).toBe(503);
          expect((error as Error).message).toContain('could not be authenticated');
        }
    } finally {
      await h.close();
    }
  });

  it('still reads a run that is open to its tenant', async () => {
    const h = await harness();
    try {
      const { runId } = await h.service.start(h.ctx('tenant', ''), 'demo', { messages: MESSAGES });
      await h.settle();
      const ctx = h.ctx('tenant', '');
      ctx.state.set(AUTHENTICATION_FAILURE_STATE_KEY, 'unavailable');
      expect((await h.service.get(ctx, runId)).status).toBe('completed');
    } finally {
      await h.close();
    }
  });
});
