import { describe, it, expect, vi } from 'vitest';
import { harness, definition } from '../fixtures/harness.ts';
import { AUTHENTICATION_FAILURE_STATE_KEY, httpStatusHintOf } from '@setu-ts/common';
import { principalIdOf } from '../../src/approvals/approvals.ts';
describe('tenant isolation', () => {
  it('V12-137 preserves request access rules for explicitly started runs', async () => {
    const h = await harness();
    try {
      const { runId } = await h.service.startAs({ tenantId: 't1', principalId: 'u1' }, 'demo', {
        messages: [],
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
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: [] });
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
      const noTenant = await h.service.start(h.ctx('', ''), 'demo', { messages: [] });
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
      const { runId } = await h.service.start(h.ctx('tenant', 'owner'), 'demo', { messages: [] });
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
      const shared = await h.service.start(h.ctx('tenant', ''), 'demo', { messages: [] });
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
        messages: [],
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
    const h = await harness();
    const create = vi.spyOn(h.store, 'create');
    try {
      for (const id of ['', 42, null, undefined]) {
        const ctx = h.ctx();
        Object.defineProperty(ctx.request, 'user', { value: { id } });
        await expect(h.service.start(ctx, 'demo', { messages: [] })).rejects.toThrow(TypeError);
        expect(() => principalIdOf(ctx)).toThrow("no usable 'id'");
      }
      expect(create).not.toHaveBeenCalled();
      expect(principalIdOf(h.ctx('tenant', ''))).toBeNull();
      expect(principalIdOf(h.ctx('tenant', 'user'))).toBe('user');
    } finally {
      await h.close();
    }
  });
});

it('starts no run for a caller nobody could identify', async () => {
  const h = await harness();
  const create = vi.spyOn(h.store, 'create');
  try {
    const ctx = h.ctx('tenant', '');
    ctx.state.set(AUTHENTICATION_FAILURE_STATE_KEY, 'unavailable');
    const error = await h.service.start(ctx, 'demo', { messages: [] }).catch((e: unknown) => e);
    expect(httpStatusHintOf(error)?.status).toBe(503);
    expect(create).not.toHaveBeenCalled();
  } finally {
    await h.close();
  }
});
