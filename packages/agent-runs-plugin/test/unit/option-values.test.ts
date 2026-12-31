/* eslint-disable require-await -- Fakes preserve asynchronous provider and tool contracts. */
import { describe, expect, it, vi } from 'vitest';
import { jsonSchema } from 'ai';
import { AgentRunDefinitionError } from '@setu-ts/common';
import { createDatabaseAgentRunStore } from '@setu-ts/database-plugin';
import type { AiRuntime } from '../../src/runtime/ai-runtime.ts';
import { refusedValues } from '../../../common/test/fixtures/odd-values.ts';
import { AgentRunsPlugin, defineAgentRun } from '../../src/index.ts';
import type {
  AgentRunApprovalOptions,
  AgentRunDefinition,
  AgentRunsPluginOptions,
} from '../../src/index.ts';
import { AgentRunService } from '../../src/service/agent-run-service.ts';
import { runTool } from '../../src/loop/tool-runner.ts';
import { definition, fakeAi, failureLogger, harness, MESSAGES } from '../fixtures/harness.ts';

type Case =
  | {
      kind: Parameters<typeof refusedValues>[0];
      accept: readonly string[];
      control: unknown;
      below?: unknown;
      above?: unknown;
      extraRefused?: readonly unknown[];
    }
  | { skip: string };

function cases<T>(
  name: string,
  table: Record<keyof Required<T>, Case>,
  build: (key: string, value: unknown) => unknown,
  display: (key: string) => string = (key) => key,
): void {
  describe(name, () => {
    for (const [key, row] of Object.entries<Case>(table)) {
      if ('skip' in row) continue;
      it(`${key} accepts its declared values`, () => {
        for (const input of refusedValues(row.kind, row.accept)) {
          const value = input.make();
          if (value instanceof Promise) void value.catch(() => undefined);
          expect(() => build(key, value), input.label).toThrow(display(key));
        }
        for (const value of row.extraRefused ?? []) {
          expect(() => build(key, value)).toThrow(display(key));
        }
        if (row.below !== undefined) {
          expect(() => build(key, row.below)).toThrow(display(key));
        }
        if (row.above !== undefined) {
          expect(() => build(key, row.above)).toThrow(display(key));
        }
        expect(() => build(key, row.control)).not.toThrow();
      });
    }
  });
}

const countCase = {
  kind: 'number',
  accept: ['undefined', 'one'],
  control: 25,
} as const;
const timerCase = {
  kind: 'timerMs',
  accept: ['undefined'],
  control: 1000,
} as const;

cases<AgentRunsPluginOptions>(
  'AgentRunsPlugin options',
  {
    store: {
      kind: 'object',
      accept: ['function'],
      control: createDatabaseAgentRunStore(),
      extraRefused: [{}, { verify: 'x' }],
    },
    definitions: {
      kind: 'object',
      accept: [],
      control: [definition()],
      extraRefused: [[], [null], ['x'], [definition(), definition()]],
    },
    leaseMs: { ...timerCase, control: 30_000 },
    maxClockSkewMs: {
      kind: 'number',
      accept: ['undefined', 'zero', 'one'],
      control: 5_000,
      above: 60_001,
    },
    sweepIntervalMs: { ...timerCase, accept: ['undefined', 'zero'], control: 5_000 },
    sweepBatch: countCase,
    retentionMs: { ...countCase, control: 86_400_000 },
    flushIntervalMs: { ...timerCase, control: 100 },
    flushChunks: { ...countCase, control: 64 },
    maxLogBytes: { ...countCase, control: 8 * 1024 * 1024 },
    pollIntervalMs: { ...timerCase, control: 250 },
    maxInputBytes: { ...countCase, control: 262_144 },
    maxCrashes: {
      kind: 'number',
      accept: ['undefined', 'one'],
      control: 5,
      below: 0,
      above: 1001,
      extraRefused: [1.5, '5'],
    },
    background: { kind: 'func', accept: ['undefined'], control: () => {} },
    onApprovalPending: { kind: 'func', accept: ['undefined'], control: () => {} },
  },
  (key, value) =>
    AgentRunsPlugin({
      store: createDatabaseAgentRunStore(),
      definitions: [definition()],
      [key]: value,
    } as unknown as AgentRunsPluginOptions),
);

cases<AgentRunDefinition>(
  'AgentRunDefinition options',
  {
    name: { kind: 'text', accept: [], control: 'demo' },
    version: { kind: 'text', accept: [], control: '1' },
    compatibleVersions: { kind: 'textList', accept: ['undefined'], control: ['0'] },
    model: { kind: 'func', accept: [], control: () => 'provider/model' },
    system: { skip: 'only its type is checked; see the system prompt test' },
    tools: {
      kind: 'object',
      accept: ['undefined'],
      control: { act: { inputSchema: jsonSchema({}), execute: () => null } },
      extraRefused: [
        { act: {} },
        { act: { inputSchema: {}, execute: 'x' } },
        { act: { execute: () => null } },
        { act: { inputSchema: false, execute: () => null } },
        { act: { inputSchema: 'object', execute: () => null } },
      ],
    },
    toolsContext: { kind: 'func', accept: ['undefined'], control: () => ({}) },
    transactionalTools: {
      kind: 'textList',
      accept: ['undefined'],
      control: [],
      extraRefused: [['act'], ['act', 'act'], [42], ['']],
    },
    maxSteps: { kind: 'number', accept: ['undefined', 'one'], control: 20, above: 1001 },
    maxOutputTokens: { kind: 'number', accept: [], control: 100 },
    approval: {
      kind: 'object',
      accept: ['undefined'],
      control: { tools: {} },
      extraRefused: [
        {},
        { tools: null },
        { tools: { act: true } },
        { tools: {}, timeoutMs: -1 },
        { tools: {}, canDecide: 'x' },
      ],
    },
    canAccess: { kind: 'func', accept: ['undefined'], control: () => true },
    timeouts: {
      kind: 'object',
      accept: ['undefined'],
      control: { modelMs: 1000 },
      extraRefused: [
        { bogus: 1 },
        { modelMs: -1 },
        { toolMs: 1.5 },
        { toolAttempts: 0 },
        { modelMs: 2_147_483_648 },
        null,
        'x',
        [],
      ],
    },
  },
  (key, value) =>
    defineAgentRun({
      name: 'demo',
      version: '1',
      model: () => 'provider/model',
      maxOutputTokens: 100,
      [key]: value,
    } as unknown as AgentRunDefinition),
);

cases<AgentRunApprovalOptions>(
  'AgentRunApprovalOptions',
  {
    tools: {
      kind: 'record',
      accept: [],
      control: { act: true },
      extraRefused: [{ act: false }, { act: 'yes' }, { missing: true }, { act: 1 }],
    },
    timeoutMs: {
      kind: 'number',
      accept: ['undefined', 'one'],
      control: 86_400_000,
      above: 2_592_000_001,
    },
    canDecide: { kind: 'func', accept: ['undefined'], control: () => true },
  },
  (key, value) =>
    defineAgentRun({
      name: 'demo',
      version: '1',
      model: () => 'provider/model',
      maxOutputTokens: 100,
      tools: { act: { inputSchema: jsonSchema({}), execute: () => null } },
      approval: { tools: { act: true }, [key]: value },
    } as unknown as AgentRunDefinition),
  (key) => `approval.${key}`,
);

type AgentRunTimeouts = NonNullable<AgentRunDefinition['timeouts']>;

cases<AgentRunTimeouts>(
  'AgentRunDefinition timeouts',
  {
    modelMs: { ...timerCase, control: 1000 },
    toolMs: { ...timerCase, control: 1000 },
    toolAttempts: { kind: 'number', accept: ['undefined', 'one'], control: 3 },
  },
  (key, value) =>
    defineAgentRun({
      name: 'demo',
      version: '1',
      model: () => 'provider/model',
      maxOutputTokens: 100,
      timeouts: { [key]: value },
    } as unknown as AgentRunDefinition),
  (key) => `timeouts.${key}`,
);

describe('defineAgentRun', () => {
  it('keeps a system prompt exactly as written', () => {
    for (const system of ['', ' indented', 'Two lines.\nAnd a last break.\n'])
      expect(definition({ system }).system).toBe(system);
    for (const system of [null, 1, true, ['x']])
      expect(() => definition({ system } as never)).toThrow(/'system' must be a string/);
  });

  it('accepts a schema given as a function', () => {
    const inputSchema = () => jsonSchema({});
    const tools = { act: { inputSchema, execute: () => null } } as never;
    expect(definition({ tools }).tools?.act?.inputSchema).toBe(inputSchema);
  });

  it('calls the callbacks on the definition, with its other members', () => {
    const own = defineAgentRun({
      name: 'demo',
      version: '1',
      maxOutputTokens: 100,
      provider: 'provider/model',
      model(this: { provider: string }) {
        return this.provider;
      },
    } as unknown as AgentRunDefinition);
    expect(own.model({} as never)).toBe('provider/model');
  });

  it('keeps the rules of a definition written as a class', () => {
    class Tool {
      readonly inputSchema = jsonSchema({});
      readonly answer = 'done';
      get description(): string {
        return 'Acts.';
      }
      get contextSchema(): unknown {
        return this.inputSchema;
      }
      execute(): string {
        return this.answer;
      }
    }
    class Approval {
      readonly tools = { act: true } as const;
      readonly allowed = false;
      get timeoutMs(): number {
        return 1000;
      }
      canDecide(): boolean {
        return this.allowed;
      }
    }
    class Definition {
      readonly name = 'demo';
      readonly version = '1';
      readonly maxOutputTokens = 100;
      readonly tools = { act: new Tool() };
      readonly approval = new Approval();
      readonly allowed = false;
      get system(): string {
        return 'Be brief.';
      }
      model(): string {
        return 'provider/model';
      }
      canAccess(): boolean {
        return this.allowed;
      }
      toolsContext(): Record<string, unknown> {
        return { allowed: this.allowed };
      }
    }
    const run = defineAgentRun(new Definition() as unknown as AgentRunDefinition);
    expect(run.system).toBe('Be brief.');
    expect(run.model({} as never)).toBe('provider/model');
    expect(run.canAccess?.(undefined, {} as never)).toBe(false);
    expect(run.toolsContext?.({} as never, {} as never)).toEqual({ allowed: false });
    expect(run.approval?.canDecide?.(undefined, {} as never)).toBe(false);
    expect(run.approval?.timeoutMs).toBe(1000);
    expect(run.tools?.act?.execute?.({}, {} as never)).toBe('done');
    expect(run.tools?.act?.description).toBe('Acts.');
    expect(run.tools?.act?.contextSchema).toBe(run.tools?.act?.inputSchema);
  });

  it('keeps a member that was not given as not given', () => {
    let reads = 0;
    const run = defineAgentRun({
      name: 'demo',
      version: '1',
      model: () => 'provider/model',
      maxOutputTokens: 100,
      get system() {
        return (reads++ === 0 ? undefined : 5) as never;
      },
    });
    expect(run.system).toBeUndefined();
  });

  it('reports an unusable definition entry with the same error class as its values', () => {
    for (const entry of [null, 'x', { name: '' }]) {
      const act = () =>
        AgentRunsPlugin({
          store: createDatabaseAgentRunStore(),
          definitions: [entry as unknown as AgentRunDefinition],
        });
      expect(act).toThrow(AgentRunDefinitionError);
    }
  });
});

describe('approval timeoutMs', () => {
  it('accepts a deadline longer than a runtime timer allows', () => {
    expect(() =>
      defineAgentRun({
        name: 'demo',
        version: '1',
        model: () => 'provider/model',
        maxOutputTokens: 100,
        approval: { tools: {}, timeoutMs: 2_592_000_000 },
      }),
    ).not.toThrow();
  });
});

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

async function settleService(service: AgentRunService): Promise<void> {
  while (service.work.size) await Promise.all([...service.work]);
}

describe('canAccess answers', () => {
  it('awaits an async answer and only true allows', async () => {
    const h = await harness(
      definition({
        canAccess: async (principal) => principal?.id === 'auditor',
      }),
    );
    try {
      const { runId } = await h.service.start(h.ctx('tenant', 'owner'), 'demo', {
        messages: MESSAGES,
      });
      await h.settle();
      expect((await h.service.get(h.ctx('tenant', 'auditor'), runId)).status).toBe('completed');
      await expect(h.service.get(h.ctx('tenant', 'owner'), runId)).rejects.toMatchObject({
        name: 'AgentRunNotFoundError',
      });
      await expect(h.service.get(h.ctx('tenant', 'auditor'), 'missing')).rejects.toMatchObject({
        name: 'AgentRunNotFoundError',
        message: 'Agent run not found.',
      });
    } finally {
      await h.close();
    }
  });

  it('treats a non-boolean answer like false and logs once', async () => {
    const h = await harness(
      definition({
        canAccess: async () => 'yes' as unknown as boolean,
      }),
    );
    const logger = failureLogger();
    const service = new AgentRunService({ ...h.deps, logger });
    try {
      const { runId } = await service.start(h.ctx('tenant', 'owner'), 'demo', {
        messages: MESSAGES,
      });
      await settleService(service);
      await expect(service.get(h.ctx('tenant', 'owner'), runId)).rejects.toMatchObject({
        name: 'AgentRunNotFoundError',
      });
      await expect(service.get(h.ctx('tenant', 'owner'), runId)).rejects.toMatchObject({
        name: 'AgentRunNotFoundError',
      });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.debug).toHaveBeenCalledTimes(1);
    } finally {
      service.close();
      await h.close();
    }
  });
});

describe('canDecide answers', () => {
  it('awaits an async canDecide and only true decides', async () => {
    const h = await harness(
      definition({
        maxSteps: 1,
        tools: { act: { inputSchema: jsonSchema({}), execute: () => 'done' } },
        approval: { tools: { act: true }, canDecide: async () => true },
      }),
      fakeAi([reply]),
    );
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await h.settle();
      const approval = (await h.service.get(h.ctx(), runId)).pendingApprovals[0]!;
      await h.service.decide(h.ctx(), runId, approval.id, { approved: true });
      await h.settle();
      expect((await h.service.get(h.ctx(), runId)).status).toBe('completed');
    } finally {
      await h.close();
    }
  });

  it('refuses a decision whose policy answered after the deadline', async () => {
    let late = (): void => {};
    const h = await harness(
      definition({
        maxSteps: 1,
        tools: { act: { inputSchema: jsonSchema({}), execute: () => 'done' } },
        approval: {
          tools: { act: true },
          timeoutMs: 1000,
          canDecide: () => {
            late();
            return Promise.resolve(true);
          },
        },
      }),
      fakeAi([reply]),
    );
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await h.settle();
      const approval = (await h.service.get(h.ctx(), runId)).pendingApprovals[0]!;
      const now = h.runtime.now();
      late = () => void vi.spyOn(h.runtime, 'now').mockReturnValue(now + 1001);
      await expect(
        h.service.decide(h.ctx(), runId, approval.id, { approved: true }),
      ).rejects.toMatchObject({ name: 'AgentRunApprovalError' });
      expect((await h.store.approvals(runId))[0]?.status).toBe('pending');
    } finally {
      vi.restoreAllMocks();
      await h.close();
    }
  });

  it('refuses an async canDecide answer of false', async () => {
    const h = await harness(
      definition({
        maxSteps: 1,
        tools: { act: { inputSchema: jsonSchema({}), execute: () => 'done' } },
        approval: { tools: { act: true }, canDecide: async () => false },
      }),
      fakeAi([reply]),
    );
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await h.settle();
      const approval = (await h.service.get(h.ctx(), runId)).pendingApprovals[0]!;
      await expect(
        h.service.decide(h.ctx(), runId, approval.id, { approved: true }),
      ).rejects.toMatchObject({ name: 'AgentRunApprovalError' });
    } finally {
      await h.close();
    }
  });

  it('treats a non-boolean canDecide answer like false', async () => {
    const h = await harness(
      definition({
        maxSteps: 1,
        tools: { act: { inputSchema: jsonSchema({}), execute: () => 'done' } },
        approval: { tools: { act: true }, canDecide: async () => 'yes' as unknown as boolean },
      }),
      fakeAi([reply]),
    );
    const logger = failureLogger();
    const service = new AgentRunService({ ...h.deps, logger });
    try {
      const { runId } = await service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await settleService(service);
      const approval = (await service.get(h.ctx(), runId)).pendingApprovals[0]!;
      await expect(
        service.decide(h.ctx(), runId, approval.id, { approved: true }),
      ).rejects.toMatchObject({ name: 'AgentRunApprovalError' });
      expect((await service.get(h.ctx(), runId)).pendingApprovals).toHaveLength(1);
      expect(logger.warn).toHaveBeenCalledTimes(1);
    } finally {
      service.close();
      await h.close();
    }
  });
});

describe('approval policy answers', () => {
  it('asks a person when a policy answers a non-boolean value', async () => {
    const execute = vi.fn(() => 'done');
    const h = await harness(
      definition({
        maxSteps: 1,
        tools: { act: { inputSchema: jsonSchema({}), execute } },
        approval: { tools: { act: () => 0 as unknown as boolean } },
      }),
      fakeAi([reply]),
    );
    const logger = failureLogger();
    const service = new AgentRunService({ ...h.deps, logger });
    try {
      const { runId } = await service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await settleService(service);
      expect((await service.get(h.ctx(), runId)).status).toBe('waiting');
      expect(execute).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("'approval.tools'"));
    } finally {
      service.close();
      await h.close();
    }
  });

  it('skips the approval when a policy answers false', async () => {
    const execute = vi.fn(() => 'done');
    const h = await harness(
      definition({
        maxSteps: 1,
        tools: { act: { inputSchema: jsonSchema({}), execute } },
        approval: { tools: { act: async () => false } },
      }),
      fakeAi([reply]),
    );
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await h.settle();
      expect((await h.service.get(h.ctx(), runId)).status).toBe('completed');
      expect(execute).toHaveBeenCalledOnce();
    } finally {
      await h.close();
    }
  });
});

describe('async model and toolsContext', () => {
  it('awaits an async model factory', async () => {
    const base = fakeAi();
    const ai: AiRuntime = {
      headers: base.headers,
      asSchema: base.asSchema,
      modelSchema: base.modelSchema,
      isModelMessage: base.isModelMessage,
      model: (options) => {
        if (options.model !== 'provider/model')
          throw new Error('model factory answer was not awaited');
        return base.model(options);
      },
    };
    const h = await harness(definition({ model: async () => 'provider/model' }), ai);
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await h.settle();
      expect((await h.service.get(h.ctx(), runId)).status).toBe('completed');
    } finally {
      await h.close();
    }
  });

  it('awaits an async toolsContext', async () => {
    const seenContexts: unknown[] = [];
    const execute = vi.fn(
      async (_input: unknown, options: import('ai').ToolExecutionOptions<unknown>) => {
        seenContexts.push(options.context);
        return 'done';
      },
    );
    const h = await harness(
      definition({
        maxSteps: 1,
        tools: { act: { inputSchema: jsonSchema({}), execute } },
        toolsContext: async () => ({ act: 'ctx-value' }),
      }),
      fakeAi([reply]),
    );
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await h.settle();
      expect((await h.service.get(h.ctx(), runId)).status).toBe('completed');
      expect(execute).toHaveBeenCalledOnce();
      expect(seenContexts).toEqual(['ctx-value']);
    } finally {
      await h.close();
    }
  });
});

describe('answers that arrive after the deadline', () => {
  it('starts no model call for a model chosen too late', async () => {
    let choose!: (model: string) => void;
    const chosen = new Promise<string>((resolve) => (choose = resolve));
    const ai = fakeAi();
    const h = await harness(definition({ model: () => chosen, timeouts: { modelMs: 10 } }), ai);
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      for (let i = 0; i < 100; i++) await Promise.resolve();
      h.fire(10);
      await h.settle();
      expect((await h.store.get(runId))?.status).toBe('failed');
      choose('provider/model');
      for (let i = 0; i < 100; i++) await Promise.resolve();
      expect(ai.model).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });

  it('starts no tool for a context built too late', async () => {
    const execute = vi.fn(() => 'done');
    const deadline = new AbortController();
    const h = await harness();
    try {
      const result = await runTool(
        h.deps,
        definition({
          tools: { act: { inputSchema: jsonSchema({}), execute } },
          toolsContext: async () => {
            deadline.abort(new Error('late'));
            return {};
          },
        }),
        {
          runId: 'run',
          tenantId: 'tenant',
          principalId: 'user',
          services: h.deps.services,
          signal: deadline.signal,
        } as never,
        'key',
        { toolCallId: 'c', toolName: 'act', input: {}, value: {} },
        [],
      );
      expect(result.error).toBe(true);
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });
});

describe('background callback', () => {
  it('reports a throwing background callback without failing the start', async () => {
    const h = await harness();
    const logger = failureLogger();
    const service = new AgentRunService({
      ...h.deps,
      logger,
      background: () => {
        throw new Error('host refused');
      },
    });
    try {
      const { runId } = await service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await settleService(service);
      expect((await service.get(h.ctx(), runId)).status).toBe('completed');
      expect(logger.warn).toHaveBeenCalledWith(
        'Agent run background callback failed.',
        expect.anything(),
      );
    } finally {
      service.close();
      await h.close();
    }
  });

  it('hands the work promise to a background callback', async () => {
    const h = await harness();
    const background = vi.fn();
    const service = new AgentRunService({ ...h.deps, background });
    try {
      await service.start(h.ctx(), 'demo', { messages: MESSAGES });
      expect(background).toHaveBeenCalledWith(expect.anything(), expect.any(Promise));
    } finally {
      service.close();
      await h.close();
    }
  });
});
