import { describe, it, expect, vi } from 'vitest';
import { jsonSchema } from 'ai';
import { harness, definition, fakeAi, failureLogger, MESSAGES } from '../fixtures/harness.ts';
import { AgentRunService } from '../../src/service/agent-run-service.ts';
import { AgentRunsPlugin } from '../../src/index.ts';
import { createDatabaseAgentRunStore } from '@setu-ts/database-plugin';
import type { AgentRunPendingApproval } from '@setu-ts/common';
import type { AgentRunContext } from '../../src/index.ts';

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

function waitingDefinition(
  overrides: Parameters<typeof definition>[0] = {},
): ReturnType<typeof definition> {
  return definition({
    maxSteps: 1,
    tools: { act: { inputSchema: jsonSchema({}), execute: () => 'done' } },
    approval: { tools: { act: true } },
    ...overrides,
  });
}

async function waitingService(
  onApprovalPending: (approval: AgentRunPendingApproval, run: AgentRunContext) => unknown,
  options: { background?: (ctx: never, work: Promise<void>) => void; logger?: unknown } = {},
) {
  const h = await harness(waitingDefinition(), fakeAi([reply]));
  const service = new AgentRunService({
    ...h.deps,
    onApprovalPending,
    ...(options.background === undefined ? {} : { background: options.background as never }),
    ...(options.logger === undefined ? {} : { logger: options.logger as never }),
  });
  return { h, service };
}

async function settle(service: AgentRunService): Promise<void> {
  while (service.work.size) await Promise.all([...service.work]);
}

describe('onApprovalPending', () => {
  it('is called once, after the row is stored and the request chunk emitted', async () => {
    const seen: {
      approval: AgentRunPendingApproval;
      run: AgentRunContext;
      chunks: unknown[];
      stored: number[];
    }[] = [];
    const { h, service } = await waitingService((approval, run) => {
      seen.push({
        approval,
        run,
        chunks: (service.active.get(run.runId)?.snapshot() ?? []).map((entry) => entry.chunk),
        stored: [],
      });
      void h.store.approvals(run.runId).then((rows) => {
        seen[0]!.stored.push(rows.length);
      });
    });
    try {
      const { runId } = await service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await settle(service);
      expect((await h.store.get(runId))?.status).toBe('waiting');
      expect(seen).toHaveLength(1);
      expect(seen[0]?.approval).toMatchObject({
        runId,
        toolCallId: 'c',
        toolName: 'act',
        status: 'pending',
        definition: 'demo',
        principalId: 'user',
      });
      expect(Object.keys(seen[0]?.approval ?? {}).sort()).toEqual([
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
      expect(seen[0]?.chunks).toContainEqual(
        expect.objectContaining({
          type: 'tool-approval-request',
          approvalId: seen[0]?.approval.id,
        }),
      );
      expect(seen[0]?.stored).toEqual([1]);
      expect(seen[0]?.run).toMatchObject({
        runId,
        tenantId: 'tenant',
        principalId: 'user',
      });
      expect(seen[0]?.run.signal.aborted).toBe(false);
      // Deciding does not abort the signal handed to the callback.
      const approval = (await service.get(h.ctx(), runId)).pendingApprovals[0]!;
      await service.decide(h.ctx(), runId, approval.id, { approved: true });
      await settle(service);
      expect(seen[0]?.run.signal.aborted).toBe(false);
      expect(seen).toHaveLength(1);
    } finally {
      service.close();
      await h.close();
    }
  });
  it('does not hold the run while the callback is slow', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const called = vi.fn(() => gate);
    const { h, service } = await waitingService(called);
    try {
      const { runId } = await service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await vi.waitFor(async () => expect((await h.store.get(runId))?.status).toBe('waiting'));
      expect(called).toHaveBeenCalledOnce();
      // A person may answer before the callback is done.
      const approval = (await service.get(h.ctx(), runId)).pendingApprovals[0]!;
      await vi.waitFor(() => expect(service.active.size).toBe(0));
      await service.decide(h.ctx(), runId, approval.id, { approved: true });
      await vi.waitFor(async () => expect((await h.store.get(runId))?.status).toBe('completed'));
      release();
      await settle(service);
    } finally {
      service.close();
      await h.close();
    }
  });
  it.each([
    [
      'throws',
      () => {
        throw new Error('private-callback-text');
      },
    ],
    ['rejects', () => Promise.reject(new Error('private-callback-text'))],
  ])('warns once and keeps waiting when the callback %s', async (_label, onApprovalPending) => {
    const logger = failureLogger();
    const { h, service } = await waitingService(onApprovalPending, { logger });
    try {
      const { runId } = await service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await settle(service);
      expect((await h.store.get(runId))?.status).toBe('waiting');
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith('Agent run approval callback failed.', {
        definition: 'demo',
        tool: 'act',
        error: 'Error',
      });
      const warnCalls = (logger.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls;
      expect(JSON.stringify(warnCalls)).not.toContain('private-callback-text');
      const approval = (await service.get(h.ctx(), runId)).pendingApprovals[0]!;
      await service.decide(h.ctx(), runId, approval.id, { approved: true });
      await settle(service);
      expect((await h.store.get(runId))?.status).toBe('completed');
    } finally {
      service.close();
      await h.close();
    }
  });
  it('the background promise ends only after the callback settles', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const background = vi.fn();
    const { h, service } = await waitingService(() => gate, { background });
    try {
      await service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await vi.waitFor(() => expect(background).toHaveBeenCalledOnce());
      const work = background.mock.calls[0]![1] as Promise<void>;
      let done = false;
      void work.then(() => {
        done = true;
      });
      for (let n = 0; n < 20; n++) await Promise.resolve();
      expect(done).toBe(false);
      release();
      await work;
      expect(done).toBe(true);
    } finally {
      service.close();
      await h.close();
    }
  });
  it('drain waits for the callback', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const callback = vi.fn(() => gate);
    const { h, service } = await waitingService(callback);
    try {
      await service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await vi.waitFor(() => expect(callback).toHaveBeenCalledOnce());
      let drained = false;
      const draining = service.drain().then(() => {
        drained = true;
      });
      for (let n = 0; n < 20; n++) await Promise.resolve();
      expect(drained).toBe(false);
      release();
      await draining;
      expect(drained).toBe(true);
    } finally {
      service.close();
      await h.close();
    }
  });
  it('a callback that never settles holds back no run, lease or timer during a drain', async () => {
    const ai = fakeAi([reply]);
    const h = await harness(waitingDefinition(), ai);
    const service = new AgentRunService({
      ...h.deps,
      onApprovalPending: () => new Promise<never>(() => {}),
    });
    try {
      const waiting = await service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await vi.waitFor(async () => expect((await h.store.get(waiting.runId))?.leaseOwner).toBe(''));
      ai.model.mockImplementationOnce(() => ({
        chunks: new ReadableStream(),
        result: () => new Promise<never>(() => {}),
        failure: () => undefined,
      }));
      const busy = await service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await vi.waitFor(() => expect(ai.model).toHaveBeenCalledTimes(2));
      expect(h.timers.size).toBeGreaterThan(0);
      let drained = false;
      void service.drain().then(() => {
        drained = true;
      });
      await vi.waitFor(async () =>
        expect(await h.store.get(busy.runId)).toMatchObject({ status: 'ready', leaseOwner: '' }),
      );
      await vi.waitFor(() => expect(service.work.size).toBe(0));
      expect((await h.store.get(waiting.runId))?.status).toBe('waiting');
      expect(service.active.size).toBe(0);
      expect(h.timers.size).toBe(0);
      expect(drained).toBe(false);
    } finally {
      service.close();
      await h.close();
    }
  });
  it('is not called again for a stored approval on resume', async () => {
    const called = vi.fn();
    const { h, service } = await waitingService(called);
    try {
      const { runId } = await service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await settle(service);
      expect(called).toHaveBeenCalledOnce();
      const fresh = new AgentRunService({ ...h.deps, onApprovalPending: called });
      expect(await fresh.resume((await h.store.get(runId))!)).toBe(false);
      fresh.close();
      const approval = (await service.get(h.ctx(), runId)).pendingApprovals[0]!;
      await service.decide(h.ctx(), runId, approval.id, { approved: true });
      await settle(service);
      expect(called).toHaveBeenCalledOnce();
      expect((await h.store.get(runId))?.status).toBe('completed');
    } finally {
      service.close();
      await h.close();
    }
  });
  it('is not called when approval.tools answers false', async () => {
    const execute = vi.fn(() => 'done');
    const h = await harness(
      definition({
        maxSteps: 1,
        tools: { act: { inputSchema: jsonSchema({}), execute } },
        approval: { tools: { act: () => false } },
      }),
      fakeAi([reply]),
    );
    const called = vi.fn();
    const service = new AgentRunService({ ...h.deps, onApprovalPending: called });
    try {
      const { runId } = await service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await settle(service);
      expect((await h.store.get(runId))?.status).toBe('completed');
      expect(execute).toHaveBeenCalledOnce();
      expect(called).not.toHaveBeenCalled();
    } finally {
      service.close();
      await h.close();
    }
  });
  it('refuses a non-function onApprovalPending at plugin construction', () => {
    expect(() =>
      AgentRunsPlugin({
        store: createDatabaseAgentRunStore(),
        definitions: [definition()],
        onApprovalPending: false as never,
      }),
    ).toThrow();
  });
});
