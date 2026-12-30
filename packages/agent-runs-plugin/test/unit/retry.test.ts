/* eslint-disable require-await -- Fakes preserve asynchronous provider and tool contracts. */
import { describe, it, expect, vi } from 'vitest';
import { jsonSchema, readUIMessageStream } from 'ai';
import { AUTHENTICATION_FAILURE_STATE_KEY, httpStatusHintOf } from '@setu-ts/common';
import { harness, definition, fakeAi, row, MESSAGES } from '../fixtures/harness.ts';
import { AgentRunService } from '../../src/service/agent-run-service.ts';

type H = Awaited<ReturnType<typeof harness>>;

async function chunksOf(h: H, runId: string): Promise<Record<string, unknown>[]> {
  const run = (await h.store.get(runId))!;
  return (await h.store.chunks(run, 0)).flatMap((batch) => batch.chunks) as Record<
    string,
    unknown
  >[];
}

async function read(ctx: ReturnType<H['ctx']>): Promise<string> {
  return new Response(ctx.response.snapshot().body as ReadableStream<Uint8Array>).text();
}

function toolReply(toolCallId = 'c') {
  return {
    messages: [
      {
        role: 'assistant' as const,
        content: [{ type: 'tool-call' as const, toolCallId, toolName: 'act', input: {} }],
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
  chunks: [
    { type: 'start-step' as const },
    { type: 'text-start' as const, id: 't' },
    { type: 'text-delta' as const, id: 't', delta: 'done' },
    { type: 'text-end' as const, id: 't' },
    { type: 'finish-step' as const },
  ],
};

describe('retry after a failed model call', () => {
  it('does not run a finished tool again and replays without the error chunk', async () => {
    const execute = vi.fn(() => 'effect');
    const ai = fakeAi([
      {
        ...toolReply(),
        chunks: [
          { type: 'start-step' },
          { type: 'tool-input-available', toolCallId: 'c', toolName: 'act', input: {} },
          { type: 'finish-step' },
        ],
      },
      {
        messages: [],
        finishReason: 'error',
        usage: {},
        chunks: [{ type: 'error', errorText: 'safe' }],
      },
      doneReply,
    ]);
    const h = await harness(
      definition({ tools: { act: { inputSchema: jsonSchema({}), execute } } }),
      ai,
    );
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await h.settle();
      expect((await h.store.get(runId))?.status).toBe('failed');
      expect(execute).toHaveBeenCalledTimes(1);
      await h.service.retry(h.ctx(), runId);
      await h.settle();
      expect((await h.store.get(runId))?.status).toBe('completed');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(ai.model).toHaveBeenCalledTimes(3);
      expect((await h.service.get(h.ctx(), runId)).finishReason).toBe('stop');
      const stored = (await h.store.chunks((await h.store.get(runId))!, 0)).flatMap(
        (batch) => batch.chunks,
      );
      expect(stored.some((chunk) => (chunk as { type?: unknown }).type === 'error')).toBe(true);
      const first = stored[0] as { type?: unknown };
      expect(first.type).toBe('start');
      const ctx = h.ctx('tenant', 'user', new Headers({ 'last-event-id': '0.0.1' }));
      await h.service.respond(ctx, runId);
      const text = await read(ctx);
      expect(text).not.toContain('"type":"error"');
      const parsedChunks = text
        .split('\n')
        .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
        .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
      const stream = new ReadableStream({
        start(controller) {
          for (const chunk of parsedChunks) controller.enqueue(chunk);
          controller.close();
        },
      });
      let final: { parts?: unknown } | undefined;
      for await (const message of readUIMessageStream({ stream })) final = message;
      expect(final?.parts).toContainEqual({ type: 'text', text: 'done', state: 'done' });
    } finally {
      await h.close();
    }
  });
});

describe('retry after a tool timeout', () => {
  it('runs the tool again with the same idempotency key and restarts the count', async () => {
    const keys: string[] = [];
    let started!: () => void;
    const begun = new Promise<void>((resolve) => (started = resolve));
    const execute = vi.fn(
      (_input: unknown, options: import('ai').ToolExecutionOptions<unknown>) => {
        if (execute.mock.calls.length === 1) {
          started();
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
        toolsContext: (_run, call) => {
          keys.push(call.idempotencyKey);
          return {};
        },
        timeouts: { toolMs: 10, toolAttempts: 1 },
      }),
      ai,
    );
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await begun;
      h.fire(10);
      await h.settle();
      expect(await h.store.get(runId)).toMatchObject({
        status: 'failed',
        error: 'tool-timeout',
        toolTimeouts: 1,
      });
      await h.service.retry(h.ctx(), runId);
      await h.settle();
      expect(await h.store.get(runId)).toMatchObject({ status: 'completed', toolTimeouts: 0 });
      expect(execute).toHaveBeenCalledTimes(2);
      expect(keys).toHaveLength(2);
      expect(keys[0]).toBe(keys[1]);
      expect(keys[0]).not.toBe('');
    } finally {
      await h.close();
    }
  });
});

describe('retry after crash-limit and version-incompatible', () => {
  it('emits exactly one start chunk after a crash-limit failure', async () => {
    const h = await harness();
    try {
      await h.store.create(row({ crashes: 5 }));
      await h.service.resume((await h.store.get('run'))!);
      await h.settle();
      expect(await h.store.get('run')).toMatchObject({ status: 'failed', error: 'crash-limit' });
      expect((await chunksOf(h, 'run')).filter((chunk) => chunk.type === 'start')).toHaveLength(0);
      await h.service.retry(h.ctx(), 'run');
      await h.settle();
      expect((await h.store.get('run'))?.status).toBe('completed');
      expect((await chunksOf(h, 'run')).filter((chunk) => chunk.type === 'start')).toHaveLength(1);
    } finally {
      await h.close();
    }
  });
  it('emits exactly one start chunk when a new service knows the version', async () => {
    const h = await harness();
    const compatible = new AgentRunService({
      ...h.deps,
      definitions: new Map([['demo', definition({ compatibleVersions: ['old'] })]]),
    });
    try {
      await h.store.create(row({ version: 'old' }));
      await h.service.resume((await h.store.get('run'))!);
      await h.settle();
      expect(await h.store.get('run')).toMatchObject({
        status: 'failed',
        error: 'version-incompatible',
      });
      expect((await chunksOf(h, 'run')).filter((chunk) => chunk.type === 'start')).toHaveLength(0);
      await compatible.retry(h.ctx(), 'run');
      while (compatible.work.size) await Promise.all([...compatible.work]);
      expect((await h.store.get('run'))?.status).toBe('completed');
      expect((await chunksOf(h, 'run')).filter((chunk) => chunk.type === 'start')).toHaveLength(1);
    } finally {
      compatible.close();
      await h.close();
    }
  });
});

describe('retry access and state', () => {
  it.each(['completed', 'cancelled', 'running', 'waiting', 'ready'] as const)(
    'refuses %s runs with 409',
    async (status) => {
      const h = await harness();
      try {
        await h.store.create(row({ status }));
        const error = await h.service.retry(h.ctx(), 'run').catch((e: unknown) => e);
        expect(error).toMatchObject({ name: 'AgentRunStateError' });
        expect(httpStatusHintOf(error)?.status).toBe(409);
      } finally {
        await h.close();
      }
    },
  );
  it('returns 404 for another tenant or principal, a closed check and a missing run', async () => {
    const h = await harness();
    try {
      await h.store.create(row({ status: 'failed' }));
      for (const ctx of [h.ctx('other', 'user'), h.ctx('tenant', 'other')])
        await expect(h.service.retry(ctx, 'run')).rejects.toMatchObject({
          name: 'AgentRunNotFoundError',
        });
      await expect(h.service.retry(h.ctx(), 'missing')).rejects.toMatchObject({
        name: 'AgentRunNotFoundError',
      });
    } finally {
      await h.close();
    }
    const closed = await harness(definition({ canAccess: () => false }));
    try {
      await closed.store.create(row({ status: 'failed' }));
      await expect(closed.service.retry(closed.ctx(), 'run')).rejects.toMatchObject({
        name: 'AgentRunNotFoundError',
      });
    } finally {
      await closed.close();
    }
  });
  it('answers 503 for a caller nobody could identify, as cancel does', async () => {
    const h = await harness();
    try {
      await h.store.create(row({ status: 'failed' }));
      const ctx = h.ctx('tenant', '');
      ctx.state.set(AUTHENTICATION_FAILURE_STATE_KEY, 'unavailable');
      const error = await h.service.retry(ctx, 'run').catch((e: unknown) => e);
      expect(httpStatusHintOf(error)?.status).toBe(503);
    } finally {
      await h.close();
    }
  });
  it('refuses a run too old to retain and accepts one just young enough', async () => {
    const h = await harness();
    try {
      const { retentionMs, maxClockSkewMs } = h.deps.options;
      h.advance(2 * retentionMs);
      const now = h.runtime.now();
      await h.store.create(
        row({ id: 'old', status: 'failed', updatedAt: now - retentionMs - maxClockSkewMs - 1 }),
      );
      await expect(h.service.retry(h.ctx(), 'old')).rejects.toMatchObject({
        name: 'AgentRunStateError',
      });
      await h.store.create(
        row({ id: 'young', status: 'failed', updatedAt: now - retentionMs - maxClockSkewMs }),
      );
      await h.service.retry(h.ctx(), 'young');
      await h.settle();
      expect((await h.store.get('young'))?.status).toBe('completed');
    } finally {
      await h.close();
    }
  });
  it('lets exactly one of two simultaneous retries win', async () => {
    const execute = vi.fn(() => 'effect');
    const ai = fakeAi([toolReply(), doneReply]);
    const h = await harness(
      definition({ tools: { act: { inputSchema: jsonSchema({}), execute } } }),
      ai,
    );
    const second = new AgentRunService(h.deps);
    try {
      await h.store.create(row({ status: 'failed', leaseVersion: 3 }));
      const results = await Promise.allSettled([
        h.service.retry(h.ctx(), 'run'),
        second.retryAs({ tenantId: 'tenant', principalId: 'user' }, 'run'),
      ]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find((result) => result.status === 'rejected');
      expect(rejected).toMatchObject({
        status: 'rejected',
        reason: expect.objectContaining({ name: 'AgentRunStateError' }),
      });
      await h.settle();
      while (second.work.size) await Promise.all([...second.work]);
      expect((await h.store.get('run'))?.status).toBe('completed');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(ai.model).toHaveBeenCalledTimes(2);
    } finally {
      second.close();
      await h.close();
    }
  });
});

describe('retryAs', () => {
  it('returns 404 for a mismatched tenant or principal and for null against a user', async () => {
    const h = await harness();
    try {
      await h.store.create(row({ status: 'failed' }));
      for (const identity of [
        { tenantId: 'other', principalId: 'user' },
        { tenantId: 'tenant', principalId: 'other' },
        { tenantId: 'tenant', principalId: null },
      ])
        await expect(h.service.retryAs(identity, 'run')).rejects.toMatchObject({
          name: 'AgentRunNotFoundError',
        });
      await h.store.create(row({ id: 'open', principalId: null, status: 'failed' }));
      await expect(
        h.service.retryAs({ tenantId: 'tenant', principalId: 'user' }, 'open'),
      ).rejects.toMatchObject({ name: 'AgentRunNotFoundError' });
      await h.service.retryAs({ tenantId: 'tenant', principalId: null }, 'open');
      await h.settle();
      expect((await h.store.get('open'))?.status).toBe('completed');
    } finally {
      await h.close();
    }
  });
  it.each([
    null,
    {},
    { tenantId: 1, principalId: null },
    { tenantId: 't1', principalId: '' },
    { tenantId: 't1', principalId: 1 },
    { tenantId: 't1' },
  ])('refuses invalid identity %j with a state error before any store write', async (identity) => {
    const h = await harness();
    const update = vi.spyOn(h.store, 'update');
    try {
      await h.store.create(row({ status: 'failed' }));
      await expect(
        h.service.retryAs(identity as { tenantId: string; principalId: string | null }, 'run'),
      ).rejects.toMatchObject({ name: 'AgentRunStateError' });
      expect(update).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });
  it('calls neither canAccess nor the background hook', async () => {
    const canAccess = vi.fn(() => false);
    const background = vi.fn();
    const h = await harness(definition({ canAccess }));
    const service = new AgentRunService({ ...h.deps, background });
    try {
      await h.store.create(row({ status: 'failed' }));
      await service.retryAs({ tenantId: 'tenant', principalId: 'user' }, 'run');
      while (service.work.size) await Promise.all([...service.work]);
      expect((await h.store.get('run'))?.status).toBe('completed');
      expect(canAccess).not.toHaveBeenCalled();
      expect(background).not.toHaveBeenCalled();
    } finally {
      service.close();
      await h.close();
    }
  });
});

describe('finishReason', () => {
  it.each(['stop', 'length', 'content-filter'] as const)(
    'reports %s on the view and the finish chunk',
    async (finishReason) => {
      const ai = fakeAi([
        {
          messages: [{ role: 'assistant', content: 'hi' }],
          finishReason,
          usage: {},
        },
      ]);
      const h = await harness(definition(), ai);
      try {
        const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
        await h.settle();
        expect((await h.service.get(h.ctx(), runId)).finishReason).toBe(finishReason);
        const finish = (await chunksOf(h, runId)).find((chunk) => chunk.type === 'finish');
        expect(finish).toMatchObject({ finishReason });
      } finally {
        await h.close();
      }
    },
  );
  it('reports max-steps when the last entry ended on tool-calls at the bound', async () => {
    const execute = vi.fn(() => 'effect');
    const ai = fakeAi([toolReply()]);
    const h = await harness(
      definition({
        tools: { act: { inputSchema: jsonSchema({}), execute } },
        maxSteps: 1,
      }),
      ai,
    );
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await h.settle();
      expect((await h.store.get(runId))?.status).toBe('completed');
      expect((await h.service.get(h.ctx(), runId)).finishReason).toBe('max-steps');
      const finish = (await chunksOf(h, runId)).find((chunk) => chunk.type === 'finish');
      expect(finish).toMatchObject({ finishReason: 'tool-calls' });
    } finally {
      await h.close();
    }
  });
  it('leaves finishReason out on running, failed and entry-less completed runs', async () => {
    const h = await harness();
    try {
      await h.store.create(row({ id: 'running', status: 'running' }));
      await h.store.create(row({ id: 'failed', status: 'failed' }));
      await h.store.create(row({ id: 'empty', status: 'completed' }));
      for (const id of ['running', 'failed', 'empty'])
        expect((await h.service.get(h.ctx(), id)).finishReason).toBeUndefined();
    } finally {
      await h.close();
    }
  });
});
