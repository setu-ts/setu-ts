import { describe, it, expect, vi } from 'vitest';
import { AUTHENTICATION_FAILURE_STATE_KEY, httpStatusHintOf } from '@setu-ts/common';
import { harness, definition, row, MESSAGES } from '../fixtures/harness.ts';
import { AgentRunService } from '../../src/service/agent-run-service.ts';
import type { AgentRunApprovalRow, AgentRunRow } from '@setu-ts/common';

const LIST_TEXT =
  'The list options are not valid: status, principalId, limit (1 to 100) or cursor.';

async function createRun(
  h: Awaited<ReturnType<typeof harness>>,
  overrides: Partial<AgentRunRow> = {},
): Promise<AgentRunRow> {
  const run = row(overrides);
  await h.store.create(run);
  return run;
}

async function createApproval(
  h: Awaited<ReturnType<typeof harness>>,
  run: AgentRunRow,
  overrides: Partial<AgentRunApprovalRow> = {},
): Promise<AgentRunApprovalRow> {
  const approval: AgentRunApprovalRow = {
    id: 'approval',
    runId: run.id,
    tenantId: run.tenantId,
    seq: 0,
    toolCallId: 'c',
    toolName: 'act',
    input: {},
    status: 'pending',
    deadline: h.runtime.now() + 1000,
    decidedBy: null,
    decidedAt: null,
    reason: null,
    ...overrides,
  };
  const fresh = (await h.store.get(run.id)) ?? run;
  await h.store.createApproval(fresh, approval);
  return approval;
}

describe('AgentRunService.list', () => {
  it('shows only the caller runs by default, plus tenant-open runs without a principal', async () => {
    const h = await harness();
    try {
      await createRun(h, { id: 'own', principalId: 'user', createdAt: 30 });
      await createRun(h, { id: 'other', principalId: 'someone', createdAt: 20 });
      await createRun(h, { id: 'open', principalId: null, createdAt: 10 });
      const listed = await h.service.list(h.ctx());
      expect(listed.runs.map((run) => run.id)).toEqual(['own', 'open']);
      expect('cursor' in listed).toBe(false);
    } finally {
      await h.close();
    }
  });
  it('shows exactly the named summary keys, with error only when set', async () => {
    const h = await harness();
    try {
      await createRun(h, {
        id: 'failed',
        status: 'failed',
        error: 'execution-failed',
        createdAt: 20,
        updatedAt: 21,
      });
      await createRun(h, { id: 'ok', createdAt: 10 });
      const listed = await h.service.list(h.ctx());
      expect(listed.runs[0]).toEqual({
        id: 'failed',
        definition: 'demo',
        version: '1',
        status: 'failed',
        principalId: 'user',
        error: 'execution-failed',
        createdAt: 20,
        updatedAt: 21,
      });
      expect(Object.keys(listed.runs[1] ?? {}).sort()).toEqual([
        'createdAt',
        'definition',
        'id',
        'principalId',
        'status',
        'updatedAt',
        'version',
      ]);
    } finally {
      await h.close();
    }
  });
  it('leaves out a principal that differs only in case', async () => {
    const h = await harness();
    try {
      await createRun(h, { id: 'lower', principalId: 'user', createdAt: 20 });
      await createRun(h, { id: 'upper', principalId: 'USER', createdAt: 10 });
      // A database that compares text without case returns both.
      const service = new AgentRunService({
        ...h.deps,
        definitions: new Map([['demo', definition({ canAccess: () => true })]]),
        store: {
          ...h.store,
          list: () =>
            h.store.list({
              tenantId: 'tenant',
              limit: 10,
              visibleTo: { principalId: 'user', definitions: ['demo'] },
            }),
        },
      });
      const { runs } = await service.list(h.ctx(), { principalId: 'user' });
      expect(runs.map((run) => run.id)).toEqual(['lower']);
      expect((await service.list(h.ctx())).runs).toHaveLength(2);
    } finally {
      await h.close();
    }
  });
  it('filters by status and principalId, never by a tenant in the options', async () => {
    const h = await harness();
    try {
      await createRun(h, { id: 'failed', status: 'failed', createdAt: 30 });
      await createRun(h, { id: 'running', createdAt: 20 });
      await createRun(h, { id: 'open', principalId: null, createdAt: 10 });
      expect((await h.service.list(h.ctx(), { status: 'failed' })).runs.map((r) => r.id)).toEqual([
        'failed',
      ]);
      expect((await h.service.list(h.ctx(), { principalId: null })).runs.map((r) => r.id)).toEqual([
        'open',
      ]);
      expect(
        (await h.service.list(h.ctx(), { principalId: 'user' })).runs.map((r) => r.id),
      ).toEqual(['failed', 'running']);
      expect((await h.service.list(h.ctx(), { principalId: 'someone' })).runs).toEqual([]);
      // A tenant named in the options is an unknown key and is ignored.
      expect(
        (await h.service.list(h.ctx(), { tenantId: 'other' } as never)).runs.map((r) => r.id),
      ).toEqual(['failed', 'running', 'open']);
    } finally {
      await h.close();
    }
  });
  it('with canAccess true shows other principals for that definition only', async () => {
    const h = await harness();
    try {
      h.deps.definitions.set(
        'open',
        definition({
          name: 'open',
          canAccess: () => true,
        }),
      );
      await createRun(h, {
        id: 'open-other',
        definition: 'open',
        principalId: 'someone',
        createdAt: 30,
      });
      await createRun(h, { id: 'demo-other', principalId: 'someone', createdAt: 20 });
      await createRun(h, { id: 'demo-own', createdAt: 10 });
      const listed = await h.service.list(h.ctx());
      expect(listed.runs.map((run) => run.id)).toEqual(['open-other', 'demo-own']);
    } finally {
      await h.close();
    }
  });
  it('never shows another tenant, also with a cursor made in that tenant', async () => {
    const h = await harness();
    try {
      await createRun(h, { id: 'mine', createdAt: 10 });
      await createRun(h, { id: 'theirs', tenantId: 'other', createdAt: 20 });
      await createRun(h, { id: 'theirs-old', tenantId: 'other', createdAt: 5 });
      expect((await h.service.list(h.ctx('tenant', 'user'))).runs.map((r) => r.id)).toEqual([
        'mine',
      ]);
      const foreign = await h.service.list(h.ctx('other', 'user'), { limit: 1 });
      expect(foreign.runs.map((r) => r.id)).toEqual(['theirs']);
      expect(foreign.cursor).toBe('20.theirs');
      const withForeignCursor = await h.service.list(h.ctx('tenant', 'user'), {
        cursor: foreign.cursor!, // asserted present by the check above
      });
      expect(withForeignCursor.runs.map((r) => r.id)).toEqual(['mine']);
    } finally {
      await h.close();
    }
  });
  it('leaves out a row of another tenant that the store returned', async () => {
    const h = await harness();
    try {
      const other = row({ id: 'other', tenantId: 'TENANT', principalId: 'user' });
      vi.spyOn(h.store, 'list').mockResolvedValue({ runs: [other, row({ id: 'own' })] });
      expect((await h.service.list(h.ctx())).runs.map((run) => run.id)).toEqual(['own']);
    } finally {
      await h.close();
    }
  });
  it('fails the call when canAccess throws', async () => {
    const h = await harness(
      definition({
        canAccess: () => {
          throw new Error('access failed');
        },
      }),
    );
    try {
      await createRun(h, { id: 'own' });
      await expect(h.service.list(h.ctx())).rejects.toThrow('access failed');
    } finally {
      await h.close();
    }
  });
  it('walks pages with holes, skipping inaccessible rows without losing any', async () => {
    const h = await harness(
      definition({ canAccess: (principal, run) => principal?.id === run.principalId }),
    );
    try {
      for (const [id, principalId, createdAt] of [
        ['r1', 'user', 50],
        ['r2', 'someone', 40],
        ['r3', 'user', 30],
        ['r4', 'someone', 20],
        ['r5', 'user', 10],
      ] as const)
        await createRun(h, { id, principalId, createdAt });
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await h.service.list(h.ctx(), {
          limit: 2,
          ...(cursor === undefined ? {} : { cursor }),
        });
        seen.push(...page.runs.map((run) => run.id));
        cursor = page.cursor;
      } while (cursor !== undefined);
      expect(seen).toEqual(['r1', 'r3', 'r5']);
    } finally {
      await h.close();
    }
  });
  it('gives a cursor and an empty list after four pages of holes', async () => {
    const h = await harness(definition({ canAccess: () => false }));
    try {
      for (const [id, createdAt] of [
        ['r1', 60],
        ['r2', 50],
        ['r3', 40],
        ['r4', 30],
        ['r5', 20],
        ['r6', 10],
      ] as const)
        await createRun(h, { id, createdAt });
      const list = vi.spyOn(h.store, 'list');
      const first = await h.service.list(h.ctx(), { limit: 1 });
      expect(first.runs).toEqual([]);
      expect(first.cursor).toBe('30.r4');
      expect(list).toHaveBeenCalledTimes(4);
      const rest = await h.service.list(h.ctx(), { limit: 1, cursor: first.cursor! });
      expect(rest.runs).toEqual([]);
      expect('cursor' in rest).toBe(false);
      // The remaining two rows plus one empty page that confirms the end.
      expect(list).toHaveBeenCalledTimes(7);
    } finally {
      await h.close();
    }
  });
  it('answers 503 to a caller nobody could identify, without reading the store', async () => {
    const h = await harness();
    try {
      await createRun(h, { id: 'own' });
      const list = vi.spyOn(h.store, 'list');
      const ctx = h.ctx('tenant', '');
      ctx.state.set(AUTHENTICATION_FAILURE_STATE_KEY, 'unavailable');
      const error = await h.service.list(ctx).catch((e: unknown) => e);
      expect(httpStatusHintOf(error)).toMatchObject({ status: 503 });
      expect(list).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });
  it.each<[string, unknown, string?]>([
    ['null options', null],
    ['array options', []],
    ['unknown status', { status: 'SECRET-STATUS' }, 'SECRET-STATUS'],
    ['fractional limit', { limit: 1.5 }],
    ['limit over 100', { limit: 101 }],
    ['bad cursor', { cursor: 'SECRET-CURSOR' }, 'SECRET-CURSOR'],
    ['empty principalId', { principalId: '' }],
  ])('refuses %s with 400 and nothing of the value', async (_label, options, sentinel) => {
    const h = await harness();
    try {
      const list = vi.spyOn(h.store, 'list');
      const error = await h.service.list(h.ctx(), options as never).catch((e: unknown) => e);
      expect(error).toMatchObject({ name: 'AgentRunStateError', message: LIST_TEXT });
      expect(httpStatusHintOf(error)).toMatchObject({
        status: 400,
        title: 'Bad Request',
        detail: LIST_TEXT,
      });
      expect(JSON.stringify(httpStatusHintOf(error))).not.toContain(sentinel ?? 'SECRET');
      expect(list).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });
});

describe('AgentRunService.listApprovals', () => {
  it('shows a decider without canAccess, who still gets 404 from get and respond', async () => {
    const h = await harness(
      definition({
        approval: { tools: {}, canDecide: (principal) => principal?.id === 'reviewer' },
      }),
    );
    try {
      const run = await createRun(h, { id: 'run', status: 'waiting' });
      await createApproval(h, run);
      const listed = await h.service.listApprovals(h.ctx('tenant', 'reviewer'));
      expect(listed.approvals).toHaveLength(1);
      await expect(h.service.get(h.ctx('tenant', 'reviewer'), 'run')).rejects.toMatchObject({
        name: 'AgentRunNotFoundError',
      });
      await expect(h.service.respond(h.ctx('tenant', 'reviewer'), 'run')).rejects.toMatchObject({
        name: 'AgentRunNotFoundError',
      });
      expect(await h.service.listApprovals(h.ctx('tenant', 'stranger'))).toEqual({
        approvals: [],
      });
    } finally {
      await h.close();
    }
  });
  it('shows exactly the named keys, soonest deadline first', async () => {
    const h = await harness();
    try {
      const run = await createRun(h, { id: 'run', status: 'waiting' });
      await createApproval(h, run, { id: 'late', deadline: h.runtime.now() + 300 });
      await createApproval(h, run, { id: 'soon', deadline: h.runtime.now() + 100 });
      await createApproval(h, run, { id: 'mid', deadline: h.runtime.now() + 200 });
      const listed = await h.service.listApprovals(h.ctx());
      expect(listed.approvals.map((approval) => approval.id)).toEqual(['soon', 'mid', 'late']);
      expect(Object.keys(listed.approvals[0] ?? {}).sort()).toEqual([
        'deadline',
        'definition',
        'id',
        'input',
        'principalId',
        'runId',
        'status',
        'toolCallId',
        'toolName',
      ]);
      expect(listed.approvals[0]).toEqual({
        id: 'soon',
        runId: 'run',
        toolCallId: 'c',
        toolName: 'act',
        input: {},
        status: 'pending',
        deadline: h.runtime.now() + 100,
        definition: 'demo',
        principalId: 'user',
      });
    } finally {
      await h.close();
    }
  });
  it('asks access and decision at most once per run in one call', async () => {
    const canAccess = vi.fn(() => false);
    const canDecide = vi.fn(() => true);
    const h = await harness(
      definition({
        canAccess,
        approval: { tools: {}, canDecide },
      }),
    );
    try {
      const run = await createRun(h, { id: 'run', status: 'waiting' });
      await createApproval(h, run, { id: 'a1' });
      await createApproval(h, run, { id: 'a2' });
      const listed = await h.service.listApprovals(h.ctx('tenant', 'reviewer'));
      expect(listed.approvals).toHaveLength(2);
      expect(canAccess).toHaveBeenCalledOnce();
      expect(canDecide).toHaveBeenCalledOnce();
    } finally {
      await h.close();
    }
  });
  it('never shows another tenant and pages without losing approvals', async () => {
    const h = await harness();
    try {
      const run = await createRun(h, { id: 'run', status: 'waiting' });
      await createApproval(h, run, { id: 'a1', deadline: h.runtime.now() + 100 });
      await createApproval(h, run, { id: 'a2', deadline: h.runtime.now() + 200 });
      const foreign = await createRun(h, {
        id: 'foreign',
        tenantId: 'other',
        status: 'waiting',
      });
      await createApproval(h, foreign, { id: 'foreign-a', deadline: h.runtime.now() + 50 });
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await h.service.listApprovals(h.ctx(), {
          limit: 1,
          ...(cursor === undefined ? {} : { cursor }),
        });
        seen.push(...page.approvals.map((approval) => approval.id));
        cursor = page.cursor;
      } while (cursor !== undefined);
      expect(seen).toEqual(['a1', 'a2']);
    } finally {
      await h.close();
    }
  });
  it('answers 503 to a caller nobody could identify', async () => {
    const h = await harness();
    try {
      const pending = vi.spyOn(h.store, 'pendingApprovals');
      const ctx = h.ctx('tenant', '');
      ctx.state.set(AUTHENTICATION_FAILURE_STATE_KEY, 'unavailable');
      const error = await h.service.listApprovals(ctx).catch((e: unknown) => e);
      expect(httpStatusHintOf(error)).toMatchObject({ status: 503 });
      expect(pending).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });
  it.each<[string, unknown, string?]>([
    ['null options', null],
    ['array options', []],
    ['fractional limit', { limit: 1.5 }],
    ['limit over 100', { limit: 101 }],
    ['bad cursor', { cursor: 'SECRET-CURSOR' }, 'SECRET-CURSOR'],
  ])('refuses %s with 400 and nothing of the value', async (_label, options, sentinel) => {
    const h = await harness();
    try {
      const pending = vi.spyOn(h.store, 'pendingApprovals');
      const error = await h.service
        .listApprovals(h.ctx(), options as never)
        .catch((e: unknown) => e);
      expect(error).toMatchObject({ name: 'AgentRunStateError', message: LIST_TEXT });
      expect(httpStatusHintOf(error)).toMatchObject({
        status: 400,
        title: 'Bad Request',
        detail: LIST_TEXT,
      });
      expect(JSON.stringify(httpStatusHintOf(error))).not.toContain(sentinel ?? 'SECRET');
      expect(pending).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });
  it('starts a run through the service and lists its approval', async () => {
    const h = await harness();
    try {
      await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await h.settle();
      expect(await h.service.listApprovals(h.ctx())).toEqual({ approvals: [] });
    } finally {
      await h.close();
    }
  });
});
