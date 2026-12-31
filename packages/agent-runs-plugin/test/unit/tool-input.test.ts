/* eslint-disable require-await -- Fakes preserve asynchronous provider and tool contracts. */
import { describe, it, expect } from 'vitest';
import { jsonSchema } from 'ai';
import { z } from 'zod';
import { AgentRunLeaseLostError } from '@setu-ts/common';
import { harness, definition, fakeAi, loadAi, row, MESSAGES } from '../fixtures/harness.ts';
import type { AiRuntime } from '../../src/runtime/ai-runtime.ts';
import { AgentRunService } from '../../src/service/agent-run-service.ts';
import { claim } from '../../src/lease/lease.ts';
import { checkInputs } from '../../src/loop/tool-input.ts';

function toolReply(calls: { toolCallId: string; toolName: string; input: unknown }[]) {
  return {
    messages: [
      {
        role: 'assistant' as const,
        content: calls.map((call) => ({
          type: 'tool-call' as const,
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          input: call.input,
        })),
      },
    ],
    finishReason: 'tool-calls',
    usage: {},
  };
}
const done = {
  messages: [{ role: 'assistant' as const, content: 'done' }],
  finishReason: 'stop',
  usage: {},
};

/** A fake model behind the real SDK schema seams. */
async function realFake(replies: Parameters<typeof fakeAi>[0]): Promise<ReturnType<typeof fakeAi>> {
  const real: AiRuntime = await loadAi();
  const fake = fakeAi(replies);
  return { ...fake, asSchema: real.asSchema, modelSchema: real.modelSchema };
}

describe('modelSchema keeps the raw JSON input', () => {
  it('returns the original value on success and the failure unchanged', async () => {
    const ai = await loadAi();
    const schema = ai.modelSchema(z.object({ at: z.iso.datetime().transform((t) => new Date(t)) }));
    const input = { at: '2026-01-02T03:04:05.000Z' };
    await expect(schema.validate?.(input)).resolves.toEqual({ success: true, value: input });
    expect(await ai.asSchema(z.object({ at: z.iso.datetime() })).jsonSchema).toEqual(
      await schema.jsonSchema,
    );
    const failing = ai.modelSchema(z.object({ amount: z.number() }));
    const result = await failing.validate?.({ amount: 'x' });
    expect(result?.success).toBe(false);
    expect((result as { error: unknown }).error).toBeInstanceOf(Error);
    const bare = ai.modelSchema(jsonSchema({ type: 'object' }));
    await expect(bare.validate?.({ amount: '42' })).resolves.toEqual({
      success: true,
      value: { amount: '42' },
    });
  });
});

describe('checked tool inputs', () => {
  it('gives a Date to the policy, needsApproval and execute', async () => {
    const input = { at: '2026-01-02T03:04:05.000Z' };
    const schema = z.object({ at: z.iso.datetime().transform((t) => new Date(t)) });
    for (const viaPolicy of [true, false]) {
      const policySeen: unknown[] = [];
      const approvalSeen: unknown[] = [];
      const executed: unknown[] = [];
      const h = await harness(
        definition({
          maxSteps: 1,
          tools: {
            act: {
              inputSchema: schema,
              execute: async (value: unknown) => {
                executed.push(value);
                return 'ok';
              },
              ...(viaPolicy
                ? {}
                : {
                    needsApproval: ((value: unknown) => {
                      approvalSeen.push(value);
                      return false;
                    }) as never,
                  }),
            },
          },
          ...(viaPolicy
            ? {
                approval: {
                  tools: {
                    act: (value: unknown) => {
                      policySeen.push(value);
                      return false;
                    },
                  },
                },
              }
            : {}),
        }),
        await realFake([toolReply([{ toolCallId: 'c', toolName: 'act', input }]), done]),
      );
      try {
        const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
        await h.settle();
        expect((await h.store.get(runId))?.status).toBe('completed');
        const seen = viaPolicy ? policySeen : approvalSeen;
        expect(seen).toEqual([{ at: new Date(input.at) }]);
        expect(executed).toEqual([{ at: new Date(input.at) }]);
      } finally {
        await h.close();
      }
    }
  });

  it('turns text into a number and keeps the raw JSON in storage and chunks', async () => {
    const executed: unknown[] = [];
    const ai = await realFake([
      {
        ...toolReply([{ toolCallId: 'c', toolName: 'act', input: { amount: '42' } }]),
        chunks: [
          { type: 'start-step' },
          {
            type: 'tool-input-available',
            toolCallId: 'c',
            toolName: 'act',
            input: { amount: '42' },
          },
          { type: 'finish-step' },
        ],
      },
      done,
    ]);
    const h = await harness(
      definition({
        maxSteps: 1,
        tools: {
          act: {
            inputSchema: z.object({
              amount: z.string().transform((text) => Number(text)),
            }),
            execute: async (value: unknown) => {
              executed.push(value);
              return 'ok';
            },
          },
        },
      }),
      ai,
    );
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await h.settle();
      expect(executed).toEqual([{ amount: 42 }]);
      const run = (await h.store.get(runId))!;
      const entries = await h.store.entries(run);
      expect(JSON.stringify(entries[0]?.messages)).toContain('"amount":"42"');
      const chunks = (await h.store.chunks(run, 0)).flatMap((batch) => batch.chunks);
      expect(chunks).toContainEqual({
        type: 'tool-input-available',
        toolCallId: 'c',
        toolName: 'act',
        input: { amount: '42' },
      });
    } finally {
      await h.close();
    }
  });

  it('applies defaults, strips unknown keys and resolves lazy schemas', async () => {
    const executed: unknown[] = [];
    const h = await harness(
      definition({
        maxSteps: 1,
        tools: {
          act: {
            inputSchema: z.lazy(() => z.object({ amount: z.number().default(7) })),
            execute: async (value: unknown) => {
              executed.push(value);
              return 'ok';
            },
          },
        },
      }),
      await realFake([
        toolReply([{ toolCallId: 'c', toolName: 'act', input: { extra: 'drop' } }]),
        done,
      ]),
    );
    try {
      await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await h.settle();
      expect(executed).toEqual([{ amount: 7 }]);
    } finally {
      await h.close();
    }
  });

  it('passes the raw value through for a JSON Schema without a validator', async () => {
    const executed: unknown[] = [];
    const h = await harness(
      definition({
        maxSteps: 1,
        tools: {
          act: {
            inputSchema: jsonSchema({ type: 'object' }),
            execute: async (value: unknown) => {
              executed.push(value);
              return 'ok';
            },
          },
        },
      }),
      await realFake([
        toolReply([{ toolCallId: 'c', toolName: 'act', input: { amount: '42' } }]),
        done,
      ]),
    );
    try {
      await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await h.settle();
      expect(executed).toEqual([{ amount: '42' }]);
    } finally {
      await h.close();
    }
  });

  it('awaits an async refinement', async () => {
    const executed: unknown[] = [];
    const h = await harness(
      definition({
        maxSteps: 1,
        tools: {
          act: {
            inputSchema: z.object({
              amount: z.number().refine(async (value) => value > 0, 'positive'),
            }),
            execute: async (value: unknown) => {
              executed.push(value);
              return 'ok';
            },
          },
        },
      }),
      await realFake([
        toolReply([{ toolCallId: 'c', toolName: 'act', input: { amount: 5 } }]),
        done,
      ]),
    );
    try {
      await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await h.settle();
      expect(executed).toEqual([{ amount: 5 }]);
    } finally {
      await h.close();
    }
  });

  it('checks unknown tools, failures and throwing validators', async () => {
    const ai = await loadAi();
    const d = definition({
      tools: {
        act: {
          inputSchema: z.object({ amount: z.number() }),
          execute: () => 'ok',
        },
        boom: {
          inputSchema: jsonSchema(
            {},
            {
              validate: () => {
                throw new Error('validator failed');
              },
            },
          ),
          execute: () => 'ok',
        },
      },
    });
    const h = await harness();
    await h.store.create(row());
    const lease = (await claim(h.store, h.runtime, row(), 'A', 30000, 0))!;
    const pending = [
      { toolCallId: 'a', toolName: 'act', input: { amount: 'x' } },
      { toolCallId: 'b', toolName: 'boom', input: {} },
      { toolCallId: 'c', toolName: 'ghost', input: { raw: true } },
    ];
    const checked = await checkInputs(ai, d, pending, lease);
    lease.stop();
    await h.close();
    expect(checked[0]?.ok).toBe(false);
    expect((checked[0] as { cause: unknown }).cause).toBeInstanceOf(Error);
    expect(checked[1]).toMatchObject({ ok: false, cause: expect.any(Error) });
    expect(checked[2]).toEqual({
      toolCallId: 'c',
      toolName: 'ghost',
      input: { raw: true },
      ok: true,
      value: { raw: true },
    });
  });

  it('does not let a mutating validator change the stored messages', async () => {
    const executed: unknown[] = [];
    const h = await harness(
      definition({
        maxSteps: 1,
        tools: {
          act: {
            inputSchema: jsonSchema(
              {},
              {
                validate: (value) => {
                  (value as { nested: { x: number } }).nested.x = 99;
                  return { success: true, value };
                },
              },
            ),
            execute: async (value: unknown) => {
              executed.push(value);
              return 'ok';
            },
          },
        },
      }),
      await realFake([
        toolReply([{ toolCallId: 'c', toolName: 'act', input: { nested: { x: 1 } } }]),
        done,
      ]),
    );
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await h.settle();
      expect(executed).toEqual([{ nested: { x: 99 } }]);
      const entries = await h.store.entries((await h.store.get(runId))!);
      expect(JSON.stringify(entries[0]?.messages)).toContain('"x":1');
      expect(JSON.stringify(entries[0]?.messages)).not.toContain('"x":99');
    } finally {
      await h.close();
    }
  });
});

describe('resumed checked inputs', () => {
  it('runs a resumed text-to-number call once, with a number', async () => {
    const executed: unknown[] = [];
    const h = await harness(
      definition({
        maxSteps: 1,
        tools: {
          act: {
            inputSchema: z.object({
              amount: z.string().transform((text) => Number(text)),
            }),
            execute: async (value: unknown) => {
              executed.push(value);
              return 'ok';
            },
          },
        },
      }),
      await realFake([
        toolReply([{ toolCallId: 'c', toolName: 'act', input: { amount: '42' } }]),
        done,
      ]),
    );
    const first = new AgentRunService({
      ...h.deps,
      hooks: {
        afterModelEntry: async () => {
          throw new AgentRunLeaseLostError();
        },
      },
    });
    const second = new AgentRunService(h.deps);
    try {
      const { runId } = await first.start(h.ctx(), 'demo', { messages: MESSAGES });
      await Promise.all([...first.work]);
      expect(executed).toHaveLength(0);
      first.close();
      h.advance(35_001);
      expect((await second.sweep()).resumed).toBe(1);
      await Promise.all([...second.work]);
      expect(executed).toEqual([{ amount: 42 }]);
      expect((await second.get(h.ctx(), runId)).status).toBe('completed');
    } finally {
      first.close();
      second.close();
      await h.close();
    }
  });

  it('gives a number after an approval in between', async () => {
    const executed: unknown[] = [];
    const h = await harness(
      definition({
        maxSteps: 1,
        tools: {
          act: {
            inputSchema: z.object({
              amount: z.string().transform((text) => Number(text)),
            }),
            execute: async (value: unknown) => {
              executed.push(value);
              return 'ok';
            },
          },
        },
        approval: { tools: { act: true } },
      }),
      await realFake([
        toolReply([{ toolCallId: 'c', toolName: 'act', input: { amount: '42' } }]),
        done,
      ]),
    );
    const first = new AgentRunService({
      ...h.deps,
      hooks: {
        afterModelEntry: async () => {
          throw new AgentRunLeaseLostError();
        },
      },
    });
    const second = new AgentRunService(h.deps);
    try {
      const { runId } = await first.start(h.ctx(), 'demo', { messages: MESSAGES });
      await Promise.all([...first.work]);
      first.close();
      h.advance(35_001);
      expect((await second.sweep()).resumed).toBe(1);
      await Promise.all([...second.work]);
      expect((await second.get(h.ctx(), runId)).status).toBe('waiting');
      const approval = (await second.get(h.ctx(), runId)).pendingApprovals[0]!;
      await second.decide(h.ctx(), runId, approval.id, { approved: true });
      await Promise.all([...second.work]);
      expect(executed).toEqual([{ amount: 42 }]);
      expect((await second.get(h.ctx(), runId)).status).toBe('completed');
    } finally {
      first.close();
      second.close();
      await h.close();
    }
  });

  it('stores the raw input for a call that needs no decision and whose value JSON cannot hold', async () => {
    const h = await harness(
      definition({
        maxSteps: 1,
        tools: {
          act: {
            inputSchema: z.object({
              amount: z.string().transform((text) => BigInt(text)),
            }),
            execute: () => 'ran',
          },
        },
      }),
      await realFake([
        toolReply([{ toolCallId: 'c', toolName: 'act', input: { amount: '5' } }]),
        done,
      ]),
    );
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await h.settle();
      expect((await h.store.get(runId))?.status).toBe('completed');
      const approvals = await h.store.approvals(runId);
      expect(approvals).toHaveLength(1);
      expect(approvals[0]?.input).toEqual({ amount: '5' });
      expect(approvals[0]?.toolCallId).toBe('c');
      expect(approvals[0]?.toolName).toBe('act');
    } finally {
      await h.close();
    }
  });

  it('fails a resumed invalid call without an approval row or execution', async () => {
    const executed: string[] = [];
    const h = await harness(
      definition({
        maxSteps: 1,
        tools: {
          bad: {
            inputSchema: z.object({ amount: z.string() }),
            execute: async () => {
              executed.push('bad');
              return 'bad';
            },
          },
          good: {
            inputSchema: jsonSchema({}),
            execute: async () => {
              executed.push('good');
              return 'good';
            },
          },
        },
        approval: { tools: { good: true } },
      }),
      await realFake([
        toolReply([
          { toolCallId: 'bad', toolName: 'bad', input: { amount: 5 } },
          { toolCallId: 'good', toolName: 'good', input: {} },
        ]),
        done,
      ]),
    );
    const first = new AgentRunService({
      ...h.deps,
      hooks: {
        afterModelEntry: async () => {
          throw new AgentRunLeaseLostError();
        },
      },
    });
    const second = new AgentRunService(h.deps);
    try {
      const { runId } = await first.start(h.ctx(), 'demo', { messages: MESSAGES });
      await Promise.all([...first.work]);
      first.close();
      h.advance(35_001);
      expect((await second.sweep()).resumed).toBe(1);
      await Promise.all([...second.work]);
      expect((await second.get(h.ctx(), runId)).status).toBe('waiting');
      expect(executed).toEqual([]);
      let approvals = await h.store.approvals(runId);
      expect(approvals).toHaveLength(1);
      expect(approvals[0]?.toolCallId).toBe('good');
      const entries = await h.store.entries((await h.store.get(runId))!);
      expect(JSON.stringify(entries)).toContain('Agent tool failed.');
      const approval = approvals[0]!;
      await second.decide(h.ctx(), runId, approval.id, { approved: true });
      await Promise.all([...second.work]);
      expect(executed).toEqual(['good']);
      approvals = await h.store.approvals(runId);
      expect(approvals).toHaveLength(1);
      expect((await second.get(h.ctx(), runId)).status).toBe('completed');
    } finally {
      first.close();
      second.close();
      await h.close();
    }
  });
});
