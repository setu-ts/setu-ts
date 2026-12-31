import { describe, it, expect, vi } from 'vitest';
import { jsonSchema } from 'ai';
import { AgentRunLeaseLostError, withHttpStatusHint } from '@setu-ts/common';
import { harness, definition, fakeAi, row, MESSAGES } from '../fixtures/harness.ts';
import { AgentRunService } from '../../src/service/agent-run-service.ts';

type H = Awaited<ReturnType<typeof harness>>;
type Ai = ReturnType<typeof fakeAi>;

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}
async function expire(h: H, runId: string): Promise<void> {
  const run = (await h.store.get(runId))!;
  h.advance(run.leaseUntil + h.deps.options.maxClockSkewMs + 1 - h.runtime.now());
}
async function chunksOf(h: H, runId: string): Promise<unknown[]> {
  const run = (await h.store.get(runId))!;
  return (await h.store.chunks(run, 0)).flatMap((batch) => batch.chunks);
}
function toolReply() {
  return {
    messages: [
      {
        role: 'assistant' as const,
        content: [{ type: 'tool-call' as const, toolCallId: 'c', toolName: 'act', input: {} }],
      },
    ],
    finishReason: 'tool-calls',
    usage: {},
  };
}
const doneReply = {
  messages: [{ role: 'assistant' as const, content: 'done' }],
  finishReason: 'stop',
  usage: {},
};
async function waitForModelCalls(ai: Ai, count: number): Promise<void> {
  for (let n = 0; n < 200 && ai.model.mock.calls.length < count; n++) await Promise.resolve();
  expect(ai.model.mock.calls.length).toBeGreaterThanOrEqual(count);
}

describe('crash limit', () => {
  it('fails with crash-limit at the default after five takeovers, without another model call', async () => {
    const ai = fakeAi();
    ai.model.mockImplementation(() => {
      throw new AgentRunLeaseLostError();
    });
    const h = await harness(definition(), ai);
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await h.settle();
      expect(ai.model).toHaveBeenCalledTimes(1);
      expect(await h.store.get(runId)).toMatchObject({ status: 'running', crashes: 0 });
      for (let n = 1; n <= 5; n++) {
        await expire(h, runId);
        expect((await h.service.sweep()).resumed).toBe(1);
        expect((await h.store.get(runId))?.crashes).toBe(n);
      }
      expect(ai.model).toHaveBeenCalledTimes(5);
      expect(await h.store.get(runId)).toMatchObject({
        status: 'failed',
        error: 'crash-limit',
        leaseOwner: '',
        leaseUntil: 0,
      });
      expect(
        (await chunksOf(h, runId)).some((chunk) =>
          JSON.stringify(chunk).includes('Agent run stopped after repeated crashes.'),
        ),
      ).toBe(true);
    } finally {
      await h.close();
    }
  });
  it('fails at maxCrashes: 1 without a further model call', async () => {
    const ai = fakeAi();
    ai.model.mockImplementation(() => {
      throw new AgentRunLeaseLostError();
    });
    const h = await harness(definition(), ai);
    const service = new AgentRunService({
      ...h.deps,
      options: { ...h.deps.options, maxCrashes: 1 },
    });
    try {
      const { runId } = await service.start(h.ctx(), 'demo', { messages: MESSAGES });
      while (service.work.size) await Promise.all([...service.work]);
      expect(ai.model).toHaveBeenCalledTimes(1);
      await expire(h, runId);
      expect((await service.sweep()).resumed).toBe(1);
      expect(ai.model).toHaveBeenCalledTimes(1);
      expect(await h.store.get(runId)).toMatchObject({
        status: 'failed',
        error: 'crash-limit',
        crashes: 1,
      });
    } finally {
      service.close();
      await h.close();
    }
  });
  it('resets the count when a takeover commits a step', async () => {
    const ai = fakeAi();
    const base = ai.model.getMockImplementation()!;
    let failures = 2;
    ai.model.mockImplementation((options) => {
      if (failures-- > 0) throw new AgentRunLeaseLostError();
      return base(options);
    });
    const h = await harness(definition(), ai);
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await h.settle();
      await expire(h, runId);
      await h.service.sweep();
      expect((await h.store.get(runId))?.crashes).toBe(1);
      await expire(h, runId);
      await h.service.sweep();
      expect(await h.store.get(runId)).toMatchObject({ status: 'completed', crashes: 0 });
      expect(ai.model).toHaveBeenCalledTimes(3);
    } finally {
      await h.close();
    }
  });
  it('checks the limit before any model, tool or policy call', async () => {
    const execute = vi.fn(() => 'effect');
    const policy = vi.fn(() => true);
    const ai = fakeAi([toolReply(), doneReply]);
    const h = await harness(
      definition({
        tools: { act: { inputSchema: jsonSchema({}), execute } },
        approval: { tools: { act: policy } },
      }),
      ai,
    );
    try {
      await h.store.create(row({ crashes: 5 }));
      await h.service.resume((await h.store.get('run'))!);
      await h.settle();
      expect(ai.model).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(policy).not.toHaveBeenCalled();
      expect(await h.store.get('run')).toMatchObject({
        status: 'failed',
        error: 'crash-limit',
      });
    } finally {
      await h.close();
    }
  });
  it('lets a cancel request win over the crash limit', async () => {
    const ai = fakeAi();
    const h = await harness(definition(), ai);
    try {
      await h.store.create(row({ crashes: 5, cancelRequested: true }));
      await h.service.resume((await h.store.get('run'))!);
      await h.settle();
      expect(ai.model).not.toHaveBeenCalled();
      expect(await h.store.get('run')).toMatchObject({
        status: 'cancelled',
        error: null,
      });
    } finally {
      await h.close();
    }
  });
});

describe('hand-overs without a crash', () => {
  it('clears the owner on a tool conflict without a tool deadline', async () => {
    const execute = vi.fn(() => 'effect');
    const ai = fakeAi([toolReply(), doneReply]);
    const h = await harness(
      definition({
        tools: { act: { inputSchema: jsonSchema({}), execute } },
        transactionalTools: ['act'],
        maxSteps: 1,
      }),
      ai,
    );
    try {
      vi.spyOn(h.deps.idempotency, 'within').mockRejectedValue(
        withHttpStatusHint(new Error(), {
          status: 409,
          title: 'Conflict',
          detail: 'Conflict',
        }),
      );
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await h.settle();
      const run = (await h.store.get(runId))!;
      expect(run).toMatchObject({ status: 'running', leaseOwner: '', crashes: 0 });
      expect(run.leaseUntil).toBeGreaterThan(h.runtime.now());
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });
});

describe('drain', () => {
  it('hands a model call back as ready and a second service finishes it', async () => {
    const ai = fakeAi();
    const started = gate();
    const release = gate();
    ai.model.mockImplementation(() => {
      started.open();
      return {
        chunks: new ReadableStream({ start: (c) => c.close() }),
        failure: () => undefined,
        result: async () => {
          await release.promise;
          return {
            messages: [{ role: 'assistant', content: 'done' }],
            finishReason: 'stop',
            usage: {},
          };
        },
      };
    });
    const h = await harness(definition(), ai);
    const second = new AgentRunService(h.deps);
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await started.promise;
      await h.service.drain();
      expect(await h.store.get(runId)).toMatchObject({
        status: 'ready',
        leaseOwner: '',
        leaseUntil: 0,
        crashes: 0,
        error: null,
      });
      expect(
        (await chunksOf(h, runId)).some((chunk) => (chunk as { type?: unknown }).type === 'error'),
      ).toBe(false);
      release.open();
      expect((await second.sweep()).resumed).toBe(1);
      await Promise.all([...second.work]);
      expect(await h.store.get(runId)).toMatchObject({ status: 'completed', crashes: 0 });
    } finally {
      release.open();
      second.close();
      await h.close();
    }
  });
  it('hands a run back while a lease renewal is in flight', async () => {
    const ai = fakeAi();
    const started = gate();
    const renewing = gate();
    ai.model.mockImplementation(() => {
      started.open();
      return {
        chunks: new ReadableStream({ start: (c) => c.close() }),
        failure: () => undefined,
        result: () => new Promise<never>(() => {}),
      };
    });
    const h = await harness(definition(), ai);
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await started.promise;
      const write = h.store.update.bind(h.store);
      const update = vi.spyOn(h.store, 'update').mockImplementationOnce(async (...args) => {
        await renewing.promise;
        return await write(...args);
      });
      h.fire(10_000);
      for (let n = 0; n < 50 && update.mock.calls.length === 0; n++) await Promise.resolve();
      expect(update).toHaveBeenCalledTimes(1);
      const drained = h.service.drain();
      renewing.open();
      await drained;
      expect(await h.store.get(runId)).toMatchObject({
        status: 'ready',
        leaseOwner: '',
        leaseUntil: 0,
      });
    } finally {
      renewing.open();
      await h.close();
    }
  });
  it('adds nothing over five clean stops of the same run', async () => {
    const ai = fakeAi();
    const release = gate();
    ai.model.mockImplementation(() => ({
      chunks: new ReadableStream({ start: (c) => c.close() }),
      failure: () => undefined,
      result: async () => {
        await release.promise;
        return {
          messages: [{ role: 'assistant', content: 'done' }],
          finishReason: 'stop',
          usage: {},
        };
      },
    }));
    const h = await harness(definition(), ai);
    const services: AgentRunService[] = [];
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await waitForModelCalls(ai, 1);
      await h.service.drain();
      for (let n = 1; n <= 4; n++) {
        expect((await h.store.get(runId))?.crashes).toBe(0);
        const next = new AgentRunService(h.deps);
        services.push(next);
        expect(await next.resume((await h.store.get(runId))!)).toBe(true);
        await waitForModelCalls(ai, n + 1);
        await next.drain();
      }
      expect((await h.store.get(runId))?.crashes).toBe(0);
      const last = new AgentRunService(h.deps);
      services.push(last);
      release.open();
      expect((await last.sweep()).resumed).toBe(1);
      await Promise.all([...last.work]);
      expect(await h.store.get(runId)).toMatchObject({ status: 'completed', crashes: 0 });
      expect(ai.model).toHaveBeenCalledTimes(6);
    } finally {
      release.open();
      for (const service of services) service.close();
      await h.close();
    }
  });
  it('hands a plain tool back as ready and runs it again on resume', async () => {
    const started = gate();
    const execute = vi.fn(
      (_input: unknown, options: import('ai').ToolExecutionOptions<unknown>) => {
        if (execute.mock.calls.length === 1) {
          started.open();
          return new Promise<never>((_resolve, reject) => {
            options.abortSignal!.addEventListener(
              'abort',
              () => reject(options.abortSignal!.reason),
              { once: true },
            );
          });
        }
        return 'effect';
      },
    );
    const ai = fakeAi([toolReply(), doneReply]);
    const h = await harness(
      definition({
        tools: { act: { inputSchema: jsonSchema({}), execute } },
        maxSteps: 1,
      }),
      ai,
    );
    const second = new AgentRunService(h.deps);
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await started.promise;
      await h.service.drain();
      expect(await h.store.get(runId)).toMatchObject({
        status: 'ready',
        leaseOwner: '',
        leaseUntil: 0,
        crashes: 0,
      });
      expect(
        (await chunksOf(h, runId)).some((chunk) => (chunk as { type?: unknown }).type === 'error'),
      ).toBe(false);
      expect((await second.sweep()).resumed).toBe(1);
      await Promise.all([...second.work]);
      expect(await h.store.get(runId)).toMatchObject({ status: 'completed', crashes: 0 });
      expect(execute).toHaveBeenCalledTimes(2);
    } finally {
      second.close();
      await h.close();
    }
  });
  it('does not run a finished tool again when draining the next model call', async () => {
    const execute = vi.fn(() => 'effect');
    const ai = fakeAi([toolReply(), doneReply]);
    const base = ai.model.getMockImplementation()!;
    const started = gate();
    const release = gate();
    let calls = 0;
    ai.model.mockImplementation((options) => {
      if (++calls === 1) return base(options);
      started.open();
      return {
        chunks: new ReadableStream({ start: (c) => c.close() }),
        failure: () => undefined,
        result: async () => {
          await release.promise;
          return {
            messages: [{ role: 'assistant', content: 'done' }],
            finishReason: 'stop',
            usage: {},
          };
        },
      };
    });
    const h = await harness(
      definition({ tools: { act: { inputSchema: jsonSchema({}), execute } }, maxSteps: 2 }),
      ai,
    );
    const second = new AgentRunService(h.deps);
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await started.promise;
      expect(execute).toHaveBeenCalledTimes(1);
      await h.service.drain();
      expect(await h.store.get(runId)).toMatchObject({ status: 'ready', crashes: 0 });
      release.open();
      expect((await second.sweep()).resumed).toBe(1);
      await Promise.all([...second.work]);
      expect(await h.store.get(runId)).toMatchObject({ status: 'completed', crashes: 0 });
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      release.open();
      second.close();
      await h.close();
    }
  });
  it('hands back during a policy function and during a tool needsApproval', async () => {
    for (const kind of ['policy', 'needsApproval'] as const) {
      const started = gate();
      const held = gate();
      const policy = vi.fn(async () => {
        if (policy.mock.calls.length === 1) {
          started.open();
          await held.promise;
        }
        return false;
      });
      const execute = vi.fn(() => 'effect');
      const ai = fakeAi([toolReply(), doneReply]);
      const def =
        kind === 'policy'
          ? definition({
              tools: { act: { inputSchema: jsonSchema({}), execute } },
              approval: { tools: { act: policy } },
              maxSteps: 1,
            })
          : definition({
              tools: {
                act: {
                  inputSchema: jsonSchema({}),
                  needsApproval: policy as never,
                  execute,
                },
              },
              maxSteps: 1,
            });
      const h = await harness(def, ai);
      const second = new AgentRunService(h.deps);
      try {
        const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
        await started.promise;
        await h.service.drain();
        expect(await h.store.get(runId)).toMatchObject({
          status: 'ready',
          leaseOwner: '',
          leaseUntil: 0,
          crashes: 0,
        });
        expect(
          (await chunksOf(h, runId)).some(
            (chunk) => (chunk as { type?: unknown }).type === 'error',
          ),
        ).toBe(false);
        expect((await second.sweep()).resumed).toBe(1);
        await Promise.all([...second.work]);
        expect(await h.store.get(runId)).toMatchObject({ status: 'completed', crashes: 0 });
        expect(execute).toHaveBeenCalledTimes(1);
      } finally {
        held.open();
        second.close();
        await h.close();
      }
    }
  });
  it('keeps the lease time during a named tool so it is not taken early', async () => {
    const started = gate();
    const execute = vi.fn(
      (_input: unknown, options: import('ai').ToolExecutionOptions<unknown>) => {
        if (execute.mock.calls.length === 1) {
          started.open();
          return new Promise<never>((_resolve, reject) => {
            options.abortSignal!.addEventListener(
              'abort',
              () => reject(options.abortSignal!.reason),
              { once: true },
            );
          });
        }
        return 'ok';
      },
    );
    const ai = fakeAi([toolReply(), doneReply]);
    const h = await harness(
      definition({
        tools: { act: { inputSchema: jsonSchema({}), execute } },
        transactionalTools: ['act'],
        maxSteps: 1,
      }),
      ai,
    );
    const second = new AgentRunService(h.deps);
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await started.promise;
      const heldUntil = (await h.store.get(runId))!.leaseUntil;
      await h.service.drain();
      const handed = (await h.store.get(runId))!;
      expect(handed).toMatchObject({ status: 'running', leaseOwner: '', crashes: 0 });
      expect(handed.leaseUntil).toBe(heldUntil);
      expect((await second.sweep()).resumed).toBe(0);
      h.advance(heldUntil + h.deps.options.maxClockSkewMs + 1 - h.runtime.now());
      expect((await second.sweep()).resumed).toBe(1);
      await Promise.all([...second.work]);
      expect(await h.store.get(runId)).toMatchObject({ status: 'completed', crashes: 0 });
    } finally {
      second.close();
      await h.close();
    }
  });
  it('gives a run back when a claim is waiting on the store', async () => {
    const h = await harness();
    try {
      await h.store.create(row({ status: 'ready' }));
      const entered = gate();
      const release = gate();
      const original = h.store.update.bind(h.store);
      let gated = true;
      const update = vi.spyOn(h.store, 'update').mockImplementation(async (...args) => {
        if (gated) {
          gated = false;
          entered.open();
          await release.promise;
        }
        return original(...args);
      });
      const resuming = h.service.resume((await h.store.get('run'))!);
      await entered.promise;
      const draining = h.service.drain();
      let drained = false;
      void draining.then(() => {
        drained = true;
      });
      for (let n = 0; n < 20; n++) await Promise.resolve();
      expect(drained).toBe(false);
      release.open();
      await expect(draining).resolves.toBeUndefined();
      expect(await resuming).toBe(false);
      expect(await h.store.get('run')).toMatchObject({
        status: 'ready',
        leaseOwner: '',
        leaseUntil: 0,
        crashes: 0,
      });
      update.mockRestore();
    } finally {
      await h.close();
    }
  });
  it('resolves with nothing active and refuses a later start', async () => {
    const h = await harness();
    try {
      await expect(h.service.drain()).resolves.toBeUndefined();
      await expect(h.service.start(h.ctx(), 'demo', { messages: MESSAGES })).rejects.toThrow();
    } finally {
      await h.close();
    }
  });
});
