/* eslint-disable require-await -- Fakes preserve asynchronous provider and tool contracts. */
import { describe, it, expect, vi } from 'vitest';
import { AgentRunApprovalError, callbackAnswers, httpStatusHintOf } from '@setu-ts/common';
import { jsonSchema } from 'ai';
import { z } from 'zod';
import { harness, definition, fakeAi, row, MESSAGES } from '../fixtures/harness.ts';
import type { AgentRunDefinition } from '../../src/index.ts';
import { toolKey } from '../../src/loop/tool-runner.ts';
import { changeRun, live, parked } from '../../src/approvals/approvals.ts';
import {
  MAX_REASON_LENGTH,
  prepareApprovals,
  decideApproval,
} from '../../src/approvals/approvals.ts';
import { checkInputs } from '../../src/loop/tool-input.ts';
import { calls } from '../../src/loop/messages.ts';
import { claim } from '../../src/lease/lease.ts';
import { ChunkLog } from '../../src/log/chunk-log.ts';
import { entry } from '../fixtures/harness.ts';
const reply = {
  messages: [
    {
      role: 'assistant' as const,
      content: [{ type: 'tool-call' as const, toolCallId: 'c', toolName: 'act', input: {} }],
    },
  ],
  finishReason: 'tool-calls',
  usage: {},
};
describe('durable approvals', () => {
  for (const throughService of [false, true])
    it(`does not strand a decision racing the park transition (service=${throughService})`, async () => {
      const execute = vi.fn(() => 'effect');
      const h = await harness(
        definition({
          maxSteps: 1,
          tools: { act: { inputSchema: jsonSchema({}), execute } },
          approval: { tools: { act: true } },
        }),
        fakeAi([reply]),
      );
      let decision: Promise<void> | undefined;
      try {
        const original = h.store.update.bind(h.store);
        let raced = false;
        vi.spyOn(h.store, 'update').mockImplementation(async (id, where, data) => {
          const updated = await original(id, where, data);
          if (data.status === 'waiting' && !raced) {
            raced = true;
            const a = (await h.store.approvals(id))[0]!;
            if (throughService) decision = h.service.decide(h.ctx(), id, a.id, { approved: true });
            else await h.store.decide(a.id, { status: 'approved', decidedAt: h.runtime.now() });
          }
          return updated;
        });
        const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
        await h.settle();
        await decision;
        await h.settle();
        expect((await h.store.get(runId))?.status).toBe('completed');
        expect(execute).toHaveBeenCalledOnce();
      } finally {
        await h.close();
      }
    });
  it('persists policy outcomes once and checks decision CAS races', async () => {
    const h = await harness();
    try {
      await h.store.create(row());
      const lease = (await claim(h.store, h.runtime, row(), 'A', 30000, 0))!;
      const e = entry(lease.row, { messages: reply.messages });
      lease.row = await h.store.appendEntry(lease.row, e);
      const log = new ChunkLog(lease, h.deps.options);
      const policy = vi.fn(() => true);
      const d = definition({
        tools: { act: { inputSchema: jsonSchema({}), execute: () => null } },
        approval: { tools: { act: policy }, canDecide: () => true },
      });
      const context = {
        runId: 'run',
        tenantId: 'tenant',
        principalId: null,
        services: h.deps.services,
        signal: lease.controller.signal,
      };
      const approvalAnswers = callbackAnswers('agent-runs-plugin', 'needsApproval');
      const decideAnswers = callbackAnswers('agent-runs-plugin', 'canDecide');
      const checked = await checkInputs(h.deps.ai, d, calls(e), lease);
      const first = await prepareApprovals(lease, log, d, context, e, checked, approvalAnswers, []);
      await prepareApprovals(lease, log, d, context, e, checked, approvalAnswers, []);
      await prepareApprovals(lease, log, d, context, e, checked, approvalAnswers, []);
      expect(policy).toHaveBeenCalledTimes(1);
      await expect(
        decideApproval(
          h.store,
          lease.row,
          d,
          context,
          h.ctx(),
          'missing',
          { approved: true },
          () => 0,
          decideAnswers,
        ),
      ).rejects.toThrow();
      await expect(
        decideApproval(
          h.store,
          lease.row,
          d,
          context,
          h.ctx(),
          first[0]!.id,
          { approved: 'yes' } as never,
          () => 0,
          decideAnswers,
        ),
      ).rejects.toThrow();
      const spy = vi.spyOn(h.store, 'decide').mockResolvedValueOnce(null);
      await expect(
        decideApproval(
          h.store,
          lease.row,
          d,
          context,
          h.ctx(),
          first[0]!.id,
          { approved: true },
          () => 0,
          decideAnswers,
        ),
      ).rejects.toThrow();
      spy.mockRestore();
      await decideApproval(
        h.store,
        lease.row,
        d,
        context,
        h.ctx('tenant', ''),
        first[0]!.id,
        { approved: true },
        () => 0,
        decideAnswers,
      );
      await expect(
        decideApproval(
          h.store,
          lease.row,
          d,
          context,
          h.ctx(),
          first[0]!.id,
          { approved: true },
          () => 0,
          decideAnswers,
        ),
      ).rejects.toThrow();
      log.closeTimer();
      lease.stop();
    } finally {
      await h.close();
    }
  });
  for (const approved of [true, false])
    it(`decides once and resumes approved=${approved}`, async () => {
      const execute = vi.fn(async () => 'done');
      const policy = vi.fn(() => true);
      const h = await harness(
        definition({
          tools: { act: { inputSchema: jsonSchema({}), execute } },
          approval: { tools: { act: policy } },
          maxSteps: 1,
        }),
        fakeAi([reply]),
      );
      try {
        const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
        await h.settle();
        const view = await h.service.get(h.ctx(), runId);
        expect(view.status).toBe('waiting');
        expect(policy).toHaveBeenCalledTimes(1);
        const approval = view.pendingApprovals[0]!;
        await expect(
          h.service.decide(h.ctx('tenant', 'other'), runId, approval.id, { approved }),
        ).rejects.toMatchObject({ name: 'AgentRunNotFoundError' });
        await expect(h.service.decide(h.ctx(), runId, 'missing', { approved })).rejects.toThrow();
        // A reason that is not a bounded string is refused before it is stored (audit F4).
        for (const reason of [{ big: 'x' }, 'x'.repeat(1025)])
          await expect(
            h.service.decide(h.ctx(), runId, approval.id, {
              approved,
              reason: reason as unknown as string,
            }),
          ).rejects.toMatchObject({ name: 'AgentRunApprovalError' });
        await h.service.decide(h.ctx(), runId, approval.id, { approved, reason: 'reviewed' });
        await h.settle();
        expect((await h.service.get(h.ctx(), runId)).status).toBe('completed');
        expect(execute).toHaveBeenCalledTimes(approved ? 1 : 0);
        expect(policy).toHaveBeenCalledTimes(1);
        await expect(h.service.decide(h.ctx(), runId, approval.id, { approved })).rejects.toThrow();
      } finally {
        await h.close();
      }
    });
  it('supports custom principals, expiry refusal and cancellation while waiting', async () => {
    const h = await harness(
      definition({
        tools: { act: { inputSchema: jsonSchema({}), execute: () => null } },
        approval: { tools: { act: true }, timeoutMs: 10, canDecide: (p) => p?.id === 'reviewer' },
        maxSteps: 1,
      }),
      fakeAi([reply]),
    );
    try {
      const { runId } = await h.service.start(h.ctx('tenant', ''), 'demo', { messages: MESSAGES });
      await h.settle();
      const approval = (await h.service.get(h.ctx(), runId)).pendingApprovals[0]!;
      // The principal-less run is visible to the tenant, so a non-reviewer
      // learns only that it may not decide: 403, not 404.
      await expect(
        h.service.decide(h.ctx('tenant', 'user'), runId, approval.id, { approved: true }),
      ).rejects.toMatchObject({ name: 'AgentRunApprovalError', message: expect.any(String) });
      h.advance(11);
      await expect(
        h.service.decide(h.ctx('tenant', 'reviewer'), runId, approval.id, { approved: true }),
      ).rejects.toThrow();
      await h.service.cancel(h.ctx(), runId);
      await h.settle();
      expect((await h.store.get(runId))?.status).toBe('cancelled');
    } finally {
      await h.close();
    }
  });
  it('retries a lost run-state CAS only while the expected state holds', async () => {
    const h = await harness();
    try {
      const waiting = { ...row(), status: 'waiting' as const };
      await h.store.create(waiting);
      const update = vi.spyOn(h.store, 'update').mockResolvedValueOnce(null);
      expect((await changeRun(h.store, waiting, { status: 'ready' }, parked))?.status).toBe(
        'ready',
      );
      update.mockRestore();
      // Never matching from the start: no write at all.
      const writes = vi.spyOn(h.store, 'update');
      expect(await changeRun(h.store, row(), { status: 'ready' }, parked)).toBeNull();
      expect(writes).not.toHaveBeenCalled();
      writes.mockRestore();
      vi.spyOn(h.store, 'update').mockResolvedValue(null);
      await expect(changeRun(h.store, waiting, { status: 'ready' }, () => true)).rejects.toThrow();
      vi.spyOn(h.store, 'get').mockResolvedValue(null);
      expect(await changeRun(h.store, waiting, { status: 'ready' }, parked)).toBeNull();
    } finally {
      await h.close();
    }
  });
  it('never wakes a run another instance claimed after the stale read (review H3)', async () => {
    const h = await harness();
    try {
      const waiting = { ...row(), status: 'waiting' as const, leaseVersion: 3 };
      await h.store.create(waiting);
      // Another instance claims the run between this caller's read and its write.
      await h.store.update(
        waiting.id,
        { leaseVersion: 3 },
        { status: 'running', leaseVersion: 4, leaseOwner: 'I2', leaseUntil: 10 ** 12 },
      );
      expect(await changeRun(h.store, waiting, { status: 'ready' }, parked)).toBeNull();
      const current = await h.store.get(waiting.id);
      expect(current).toMatchObject({ status: 'running', leaseVersion: 4, leaseOwner: 'I2' });
      expect(live(current!)).toBe(true);
      expect(live({ ...current!, status: 'cancelled' })).toBe(false);
    } finally {
      await h.close();
    }
  });
  it('cancels a run whose cancel request races its park, in either order', async () => {
    for (const order of ['flag-before-park', 'park-before-flag'] as const) {
      const execute = vi.fn(() => 'effect');
      const h = await harness(
        definition({
          maxSteps: 1,
          tools: { act: { inputSchema: jsonSchema({}), execute } },
          approval: { tools: { act: true } },
        }),
        fakeAi([reply]),
      );
      try {
        const original = h.store.update.bind(h.store);
        let cancel: Promise<void> | undefined;
        let raced = false;
        vi.spyOn(h.store, 'update').mockImplementation(async (id, where, data) => {
          if (data.status === 'waiting' && !raced) {
            raced = true;
            if (order === 'flag-before-park') {
              // The cancel flag lands just before the holder parks.
              const current = (await h.store.get(id))!;
              await original(id, { leaseVersion: current.leaseVersion }, { cancelRequested: true });
              return original(id, where, data);
            }
            // The holder parks, then the cancel arrives while it is still local.
            const parkedRow = await original(id, where, data);
            cancel = h.service.cancel(h.ctx(), id);
            return parkedRow;
          }
          return original(id, where, data);
        });
        const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
        await h.settle();
        await cancel;
        await h.settle();
        expect((await h.store.get(runId))?.status, order).toBe('cancelled');
        expect(execute).not.toHaveBeenCalled();
      } finally {
        await h.close();
      }
    }
  });
});
describe('tool needsApproval', () => {
  async function startRun(def: AgentRunDefinition, ai = fakeAi([reply])) {
    const h = await harness(def, ai);
    const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
    await h.settle();
    return { h, runId };
  }
  async function decide(
    h: Awaited<ReturnType<typeof harness>>,
    runId: string,
    approved: boolean,
  ): Promise<void> {
    const approval = (await h.service.get(h.ctx(), runId)).pendingApprovals[0]!;
    await h.service.decide(h.ctx(), runId, approval.id, { approved });
    await h.settle();
  }
  for (const approved of [true, false])
    it(`a boolean true waits without an approval block (approved=${approved})`, async () => {
      const execute = vi.fn(async () => 'done');
      const { h, runId } = await startRun(
        definition({
          maxSteps: 1,
          tools: {
            act: { inputSchema: jsonSchema({}), needsApproval: true, execute },
          },
        }),
      );
      try {
        expect((await h.store.get(runId))?.status).toBe('waiting');
        expect(execute).not.toHaveBeenCalled();
        await decide(h, runId, approved);
        expect((await h.store.get(runId))?.status).toBe('completed');
        expect(execute).toHaveBeenCalledTimes(approved ? 1 : 0);
      } finally {
        await h.close();
      }
    });
  it('a boolean false runs without waiting', async () => {
    const execute = vi.fn(async () => 'done');
    const { h, runId } = await startRun(
      definition({
        maxSteps: 1,
        tools: {
          act: { inputSchema: jsonSchema({}), needsApproval: false, execute },
        },
      }),
    );
    try {
      expect((await h.store.get(runId))?.status).toBe('completed');
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      await h.close();
    }
  });
  for (const [label, answer, waits] of [
    ['true', true, true],
    ['false', false, false],
    ['a promise of true', Promise.resolve(true), true],
    ['undefined', undefined, true],
    ["'no'", 'no', true],
  ] as const)
    it(`a function answering ${label} ${waits ? 'waits' : 'runs without waiting'}`, async () => {
      const execute = vi.fn(async () => 'done');
      const decision = vi.fn(() => answer);
      const { h, runId } = await startRun(
        definition({
          maxSteps: 1,
          tools: {
            act: {
              inputSchema: jsonSchema({}),
              execute,
              needsApproval: decision as never,
            },
          },
        }),
      );
      try {
        expect(decision).toHaveBeenCalledTimes(1);
        if (!waits) {
          expect((await h.store.get(runId))?.status).toBe('completed');
          expect(execute).toHaveBeenCalledTimes(1);
          return;
        }
        expect((await h.store.get(runId))?.status).toBe('waiting');
        expect(execute).not.toHaveBeenCalled();
        await decide(h, runId, true);
        expect((await h.store.get(runId))?.status).toBe('completed');
        expect(execute).toHaveBeenCalledTimes(1);
      } finally {
        await h.close();
      }
    });
  it('asks a transactional tool without a context when that context needs the transaction', async () => {
    const seen: unknown[] = [];
    const execute = vi.fn(async () => 'done');
    const { h, runId } = await startRun(
      definition({
        maxSteps: 1,
        tools: {
          act: {
            inputSchema: jsonSchema({}),
            execute,
            needsApproval: ((_input: unknown, options: { context: unknown }) => {
              seen.push(options.context);
              return true;
            }) as never,
          },
        },
        transactionalTools: ['act'],
        toolsContext: (_run, call) => ({ act: { db: call.unitOfWork } }),
      }),
    );
    try {
      expect((await h.store.get(runId))?.status).toBe('waiting');
      expect(seen).toEqual([undefined]);
      expect(execute).not.toHaveBeenCalled();
      await decide(h, runId, true);
      expect((await h.store.get(runId))?.status).toBe('completed');
      expect(execute).toHaveBeenCalledWith(
        {},
        expect.objectContaining({ context: { db: expect.anything() } }),
      );
    } finally {
      await h.close();
    }
  });
  it('fails the run when toolsContext throws for another reason', async () => {
    const execute = vi.fn(async () => 'done');
    const needsApproval = vi.fn(() => true);
    const { h, runId } = await startRun(
      definition({
        maxSteps: 1,
        tools: { act: { inputSchema: jsonSchema({}), execute, needsApproval } },
        toolsContext: () => {
          throw new Error('no context');
        },
      }),
    );
    try {
      expect((await h.store.get(runId))?.status).toBe('failed');
      expect(needsApproval).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });
  for (const [label, second, runs] of [
    ['the same value', { b: 2, a: [1, null] }, true],
    ['another value', { a: [1, null], b: 3 }, false],
    ['another list', { a: [1], b: 2 }, false],
    ['another key', { a: [1, null], c: 2 }, false],
    ['a list for an object', [1, 2], false],
  ] as const)
    it(`${runs ? 'runs' : 'does not run'} an approved call whose schema then gives ${label}`, async () => {
      const values: unknown[] = [{ a: [1, null], b: 2 }];
      const execute = vi.fn(async () => 'done');
      const { h, runId } = await startRun(
        definition({
          maxSteps: 1,
          tools: {
            act: {
              inputSchema: jsonSchema(
                {},
                { validate: () => ({ success: true, value: values[0] }) },
              ),
              needsApproval: true,
              execute,
            },
          },
        }),
      );
      try {
        values[0] = second;
        await decide(h, runId, true);
        expect((await h.store.get(runId))?.status).toBe('completed');
        expect(execute).toHaveBeenCalledTimes(runs ? 1 : 0);
        const output = (await h.store.entries((await h.store.get(runId))!)).at(-1)?.messages;
        expect(JSON.stringify(output)).toContain(runs ? 'done' : 'Agent tool failed.');
      } finally {
        await h.close();
      }
    });
  for (const [label, overrides, runs] of [
    ['a function in approval.tools', { approval: { tools: { act: () => false } } }, false],
    ['its own function', { own: () => false }, false],
    ['no policy', {}, true],
    ['its own false', { own: false }, true],
  ] as const)
    it(`with ${label}, a call that did not wait ${runs ? 'runs' : 'does not run'} with a value that changed before a retry`, async () => {
      let value = 100;
      let died = false;
      const execute = vi.fn(async () => 'done');
      const { own, ...rest } = { own: undefined, ...overrides } as { own?: unknown };
      const d = definition({
        maxSteps: 1,
        tools: {
          act: {
            inputSchema: jsonSchema({}, { validate: () => ({ success: true, value: { value } }) }),
            ...(own === undefined ? {} : { needsApproval: own as never }),
            execute,
          },
        },
        ...rest,
      });
      const h = await harness(d, fakeAi([reply]));
      const append = h.store.appendEntry.bind(h.store);
      // The first try dies after the decision and before the tool's result is stored.
      vi.spyOn(h.store, 'appendEntry').mockImplementation(async (row, entry) => {
        if (entry.kind === 'tool' && !died) {
          died = true;
          throw new Error('database gone');
        }
        return await append(row, entry);
      });
      try {
        const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
        await h.settle();
        expect((await h.store.get(runId))?.status).toBe('failed');
        expect(execute).toHaveBeenCalledTimes(1);
        value = 520;
        await h.service.retry(h.ctx(), runId);
        await h.settle();
        expect((await h.store.get(runId))?.status).toBe('completed');
        expect(execute).toHaveBeenCalledTimes(runs ? 2 : 1);
      } finally {
        await h.close();
      }
    });
  it('passes input, call id, messages and schema-checked context to the function', async () => {
    const execute = vi.fn(async () => 'done');
    let captured:
      | {
          input: unknown;
          toolCallId: string;
          messages: unknown;
          context: unknown;
        }
      | undefined;
    let contextCall: Parameters<NonNullable<AgentRunDefinition['toolsContext']>>[1] | undefined;
    const { h, runId } = await startRun(
      definition({
        maxSteps: 1,
        tools: {
          act: {
            inputSchema: jsonSchema({}),
            contextSchema: z.object({ key: z.string() }),
            execute,
            needsApproval: ((input: unknown, options: Record<string, unknown>) => {
              captured = {
                input,
                toolCallId: options['toolCallId'] as string,
                messages: options['messages'],
                context: options['context'],
              };
              return true;
            }) as never,
          },
        },
        toolsContext: (_run, call) => {
          contextCall = call;
          return { act: { key: 'built' } };
        },
      }),
    );
    try {
      expect((await h.store.get(runId))?.status).toBe('waiting');
      expect(captured?.input).toEqual({});
      expect(captured?.toolCallId).toBe('c');
      expect(captured?.messages).toEqual([...MESSAGES, ...reply.messages]);
      expect(captured?.context).toEqual({ key: 'built' });
      expect(contextCall?.toolCallId).toBe('c');
      expect(contextCall?.toolName).toBe('act');
      expect(contextCall?.idempotencyKey).toBe(await toolKey(h.runtime, runId, 0, 'c'));
    } finally {
      await h.close();
    }
  });
  it('an approval.tools function answering false decides over needsApproval: true', async () => {
    const execute = vi.fn(async () => 'done');
    const policy = vi.fn(() => false);
    const { h, runId } = await startRun(
      definition({
        maxSteps: 1,
        tools: {
          act: { inputSchema: jsonSchema({}), needsApproval: true, execute },
        },
        approval: { tools: { act: policy } },
      }),
    );
    try {
      expect((await h.store.get(runId))?.status).toBe('completed');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(policy).toHaveBeenCalledTimes(1);
    } finally {
      await h.close();
    }
  });
  it('an approval.tools entry of true decides over needsApproval: false', async () => {
    const execute = vi.fn(async () => 'done');
    const { h, runId } = await startRun(
      definition({
        maxSteps: 1,
        tools: {
          act: { inputSchema: jsonSchema({}), needsApproval: false, execute },
        },
        approval: { tools: { act: true } },
      }),
    );
    try {
      expect((await h.store.get(runId))?.status).toBe('waiting');
      expect(execute).not.toHaveBeenCalled();
      await decide(h, runId, true);
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      await h.close();
    }
  });
  for (const [label, make] of [
    [
      'throws',
      (execute: () => string) =>
        definition({
          maxSteps: 1,
          tools: {
            act: {
              inputSchema: jsonSchema({}),
              execute,
              needsApproval: (() => {
                throw new Error('decision failed');
              }) as never,
            },
          },
        }),
    ],
    [
      'rejects',
      (execute: () => string) =>
        definition({
          maxSteps: 1,
          tools: {
            act: {
              inputSchema: jsonSchema({}),
              execute,
              needsApproval: (async () => {
                throw new Error('decision failed');
              }) as never,
            },
          },
        }),
    ],
    [
      'toolsContext throws',
      (execute: () => string) =>
        definition({
          maxSteps: 1,
          tools: {
            act: {
              inputSchema: jsonSchema({}),
              execute,
              needsApproval: () => true,
            },
          },
          toolsContext: () => {
            throw new Error('context failed');
          },
        }),
    ],
    [
      'reads call.unitOfWork',
      (execute: () => string) =>
        definition({
          maxSteps: 1,
          tools: {
            act: {
              inputSchema: jsonSchema({}),
              execute,
              needsApproval: () => true,
            },
          },
          toolsContext: (_run, call) => {
            void call.unitOfWork;
            return {};
          },
        }),
    ],
  ] as const)
    it(`fails the run when the tool decision ${label}, storing no approval`, async () => {
      const execute = vi.fn(() => 'done');
      const { h, runId } = await startRun(make(execute));
      try {
        expect((await h.store.get(runId))?.status).toBe('failed');
        expect(execute).not.toHaveBeenCalled();
        expect(await h.store.approvals(runId)).toHaveLength(0);
      } finally {
        await h.close();
      }
    });
  it('fails the run when an approval.tools function throws', async () => {
    const execute = vi.fn(async () => 'done');
    const { h, runId } = await startRun(
      definition({
        maxSteps: 1,
        tools: { act: { inputSchema: jsonSchema({}), execute } },
        approval: {
          tools: {
            act: () => {
              throw new Error('policy failed');
            },
          },
        },
      }),
    );
    try {
      expect((await h.store.get(runId))?.status).toBe('failed');
      expect(execute).not.toHaveBeenCalled();
      expect(await h.store.approvals(runId)).toHaveLength(0);
    } finally {
      await h.close();
    }
  });
  it('runs neither call when the second decision throws', async () => {
    const execute = vi.fn(async () => 'done');
    const two = {
      messages: [
        {
          role: 'assistant' as const,
          content: [
            { type: 'tool-call' as const, toolCallId: 'c1', toolName: 'act', input: {} },
            { type: 'tool-call' as const, toolCallId: 'c2', toolName: 'act', input: {} },
          ],
        },
      ],
      finishReason: 'tool-calls',
      usage: {},
    };
    const { h, runId } = await startRun(
      definition({
        maxSteps: 1,
        tools: {
          act: {
            inputSchema: jsonSchema({}),
            execute,
            needsApproval: ((_input: unknown, options: { toolCallId: string }) => {
              if (options.toolCallId === 'c2') throw new Error('second decision failed');
              return false;
            }) as never,
          },
        },
      }),
      fakeAi([two]),
    );
    try {
      expect((await h.store.get(runId))?.status).toBe('failed');
      expect(execute).not.toHaveBeenCalled();
      expect(
        (await h.store.approvals(runId)).filter((row) => row.toolCallId === 'c2'),
      ).toHaveLength(0);
    } finally {
      await h.close();
    }
  });
  for (const kind of ['tool', 'approval.tools'] as const)
    it(`cancelling while a ${kind} function never settles cancels without running the tool`, async () => {
      const execute = vi.fn(async () => 'done');
      const never = vi.fn(() => new Promise<boolean>(() => {}));
      const def = definition({
        maxSteps: 1,
        tools: {
          act: {
            inputSchema: jsonSchema({}),
            execute,
            ...(kind === 'tool' ? { needsApproval: never as never } : {}),
          },
        },
        ...(kind === 'approval.tools' ? { approval: { tools: { act: never } } } : {}),
      });
      const h = await harness(def, fakeAi([reply]));
      try {
        const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
        await vi.waitFor(() => expect(never).toHaveBeenCalledOnce());
        await h.service.cancel(h.ctx(), runId);
        await h.settle();
        expect((await h.store.get(runId))?.status).toBe('cancelled');
        expect(execute).not.toHaveBeenCalled();
      } finally {
        await h.close();
      }
    });
  it('reads a needsApproval getter and binds a method using this, through the service', async () => {
    class GetterTool {
      inputSchema = jsonSchema({});
      get needsApproval(): boolean {
        return true;
      }
      execute = vi.fn(async (): Promise<string> => 'done');
    }
    class MethodTool {
      inputSchema = jsonSchema({});
      flag = true;
      needsApproval(): boolean {
        return this.flag;
      }
      execute = vi.fn(async (): Promise<string> => 'done');
    }
    for (const tool of [new GetterTool(), new MethodTool()]) {
      const { h, runId } = await startRun(
        definition({ maxSteps: 1, tools: { act: tool as never } }),
      );
      try {
        expect((await h.store.get(runId))?.status).toBe('waiting');
        expect(tool.execute).not.toHaveBeenCalled();
        await decide(h, runId, true);
        expect(tool.execute).toHaveBeenCalledTimes(1);
      } finally {
        await h.close();
      }
    }
  });
  it('does not call the function again when a stored approval is resumed', async () => {
    const execute = vi.fn(async () => 'done');
    const decision = vi.fn(() => true);
    const { h, runId } = await startRun(
      definition({
        maxSteps: 1,
        tools: {
          act: { inputSchema: jsonSchema({}), execute, needsApproval: decision as never },
        },
      }),
    );
    try {
      expect((await h.store.get(runId))?.status).toBe('waiting');
      expect(decision).toHaveBeenCalledTimes(1);
      await decide(h, runId, true);
      expect((await h.store.get(runId))?.status).toBe('completed');
      expect(decision).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      await h.close();
    }
  });
});

describe('approval refusal reasons', () => {
  it('names the reason limit in the 400 text', () => {
    const error = new AgentRunApprovalError(400);
    expect(error.message).toContain(`at most ${MAX_REASON_LENGTH} characters`);
    expect(httpStatusHintOf(error)?.detail).toBe(error.message);
  });
  async function waiting() {
    const execute = vi.fn(async () => 'done');
    const h = await harness(
      definition({
        tools: { act: { inputSchema: jsonSchema({}), execute } },
        approval: { tools: { act: true } },
        maxSteps: 1,
      }),
      fakeAi([reply]),
    );
    const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
    await h.settle();
    const approval = (await h.service.get(h.ctx(), runId)).pendingApprovals[0]!;
    return { h, runId, approval, execute };
  }
  it('checks a bad decision shape first, without reading approvals', async () => {
    const { h, runId, approval } = await waiting();
    try {
      const approvals = vi.spyOn(h.store, 'approvals');
      for (const decision of [
        { approved: 'yes' },
        { approved: true, reason: 'x'.repeat(MAX_REASON_LENGTH + 1) },
        { approved: true, reason: { big: 'x' } },
      ])
        await expect(
          h.service.decide(h.ctx(), runId, approval.id, decision as never),
        ).rejects.toMatchObject({
          name: 'AgentRunApprovalError',
          message: expect.stringContaining(`at most ${MAX_REASON_LENGTH} characters`),
        });
      expect(approvals).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });
  it('answers unknown for a missing approval and for another run', async () => {
    const first = await waiting();
    const second = await waiting();
    try {
      await expect(
        first.h.service.decide(first.h.ctx(), first.runId, 'missing', { approved: true }),
      ).rejects.toMatchObject({
        name: 'AgentRunApprovalError',
        message: 'This run has no such approval.',
      });
      await expect(
        second.h.service.decide(second.h.ctx(), second.runId, first.approval.id, {
          approved: true,
        }),
      ).rejects.toMatchObject({
        name: 'AgentRunApprovalError',
        message: 'This run has no such approval.',
      });
    } finally {
      await first.h.close();
      await second.h.close();
    }
  });

  it('answers decided for a second decision on a run still waiting on another approval', async () => {
    const two = {
      messages: [
        {
          role: 'assistant' as const,
          content: [
            { type: 'tool-call' as const, toolCallId: 'c1', toolName: 'act', input: {} },
            { type: 'tool-call' as const, toolCallId: 'c2', toolName: 'act', input: {} },
          ],
        },
      ],
      finishReason: 'tool-calls',
      usage: {},
    };
    const execute = vi.fn(async () => 'done');
    const h = await harness(
      definition({
        tools: { act: { inputSchema: jsonSchema({}), execute } },
        approval: { tools: { act: true } },
        maxSteps: 1,
      }),
      fakeAi([two]),
    );
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await h.settle();
      const approvals = (await h.service.get(h.ctx(), runId)).pendingApprovals;
      expect(approvals).toHaveLength(2);
      await h.service.decide(h.ctx(), runId, approvals[0]!.id, { approved: true });
      const error = await h.service
        .decide(h.ctx(), runId, approvals[0]!.id, { approved: true })
        .catch((e: unknown) => e);
      expect(error).toMatchObject({
        name: 'AgentRunApprovalError',
        message: 'The approval was already decided.',
      });
      expect(httpStatusHintOf(error)?.status).toBe(409);
    } finally {
      await h.close();
    }
  });
  it('gives exactly one decided to two deciders at the same moment', async () => {
    const { h, runId, approval } = await waiting();
    try {
      const results = await Promise.allSettled([
        h.service.decide(h.ctx(), runId, approval.id, { approved: true }),
        h.service.decide(h.ctx(), runId, approval.id, { approved: true }),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find((r) => r.status === 'rejected');
      expect(rejected).toMatchObject({
        status: 'rejected',
        reason: expect.objectContaining({
          name: 'AgentRunApprovalError',
          message: 'The approval was already decided.',
        }),
      });
      await h.settle();
      expect((await h.store.get(runId))?.status).toBe('completed');
    } finally {
      await h.close();
    }
  });
  it('answers expired past the deadline', async () => {
    const h = await harness(
      definition({
        tools: { act: { inputSchema: jsonSchema({}), execute: () => null } },
        approval: { tools: { act: true }, timeoutMs: 10, canDecide: (p) => p?.id === 'reviewer' },
        maxSteps: 1,
      }),
      fakeAi([reply]),
    );
    try {
      const { runId } = await h.service.start(h.ctx('tenant', ''), 'demo', { messages: MESSAGES });
      await h.settle();
      const approval = (await h.service.get(h.ctx(), runId)).pendingApprovals[0]!;
      h.advance(11);
      await expect(
        h.service.decide(h.ctx('tenant', 'reviewer'), runId, approval.id, { approved: true }),
      ).rejects.toMatchObject({
        name: 'AgentRunApprovalError',
        message: 'The deadline of the approval has passed.',
      });
    } finally {
      await h.close();
    }
  });
  it('keeps 404 for another tenant and 403 when canDecide is false', async () => {
    const { h, runId, approval } = await waiting();
    try {
      await expect(
        h.service.decide(h.ctx('other', 'user'), runId, approval.id, { approved: true }),
      ).rejects.toMatchObject({ name: 'AgentRunNotFoundError' });
    } finally {
      await h.close();
    }
    const closed = await harness(
      definition({
        tools: { act: { inputSchema: jsonSchema({}), execute: () => null } },
        approval: { tools: { act: true }, canDecide: () => false },
        maxSteps: 1,
      }),
      fakeAi([reply]),
    );
    try {
      const { runId: id } = await closed.service.start(closed.ctx(), 'demo', {
        messages: MESSAGES,
      });
      await closed.settle();
      const approval = (await closed.service.get(closed.ctx(), id)).pendingApprovals[0]!;
      const error = await closed.service
        .decide(closed.ctx(), id, approval.id, { approved: true })
        .catch((e: unknown) => e);
      expect(httpStatusHintOf(error)?.status).toBe(403);
    } finally {
      await closed.close();
    }
  });
  async function storedResponses(
    h: Awaited<ReturnType<typeof harness>>,
    runId: string,
    approvalId: string,
  ) {
    const run = (await h.store.get(runId))!;
    return (await h.store.chunks(run, 0))
      .flatMap((batch) => batch.chunks)
      .filter(
        (chunk) =>
          (chunk as { type?: unknown }).type === 'tool-approval-response' &&
          (chunk as { approvalId?: unknown }).approvalId === approvalId,
      );
  }
  for (const approved of [true, false])
    it(`writes exactly one approval response for a parked run (approved=${approved})`, async () => {
      const { h, runId, approval } = await waiting();
      try {
        await h.service.decide(h.ctx(), runId, approval.id, { approved });
        await h.settle();
        expect(await storedResponses(h, runId, approval.id)).toHaveLength(1);
        expect((await h.store.get(runId))?.status).toBe('completed');
      } finally {
        await h.close();
      }
    });
  for (const approved of [true, false])
    it(`writes exactly one approval response while another tool keeps the run active (approved=${approved})`, async () => {
      const two = {
        messages: [
          {
            role: 'assistant' as const,
            content: [
              { type: 'tool-call' as const, toolCallId: 'c1', toolName: 'act', input: {} },
              { type: 'tool-call' as const, toolCallId: 'c2', toolName: 'act', input: {} },
            ],
          },
        ],
        finishReason: 'tool-calls',
        usage: {},
      };
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let started!: () => void;
      const begun = new Promise<void>((resolve) => (started = resolve));
      const execute = vi.fn(
        async (_input: unknown, options: import('ai').ToolExecutionOptions<unknown>) => {
          if (options.toolCallId === 'c2') {
            started();
            await gate;
          }
          return 'done';
        },
      );
      const h = await harness(
        definition({
          tools: {
            act: {
              inputSchema: jsonSchema({}),
              execute,
              needsApproval: ((_input: unknown, options: { toolCallId: string }) =>
                options.toolCallId === 'c1') as never,
            },
          },
          maxSteps: 1,
        }),
        fakeAi([two]),
      );
      try {
        const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
        await begun;
        const approval = (await h.service.get(h.ctx(), runId)).pendingApprovals[0]!;
        await h.service.decide(h.ctx(), runId, approval.id, { approved });
        release();
        await h.settle();
        expect((await h.store.get(runId))?.status).toBe('completed');
        expect(execute).toHaveBeenCalledTimes(approved ? 2 : 1);
        expect(await storedResponses(h, runId, approval.id)).toHaveLength(1);
      } finally {
        await h.close();
      }
    });
});
