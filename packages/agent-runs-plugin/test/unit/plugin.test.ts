import { describe, it, expect, vi } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import {
  DatabasePlugin,
  createDatabaseAgentRunStore,
  createDatabaseIdempotencyStore,
} from '@setu-ts/database-plugin';
import { IdempotencyPlugin } from '@setu-ts/idempotency-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  IAgentRunService,
  IAgentRunStore,
  IIdempotencyService,
  IPluginContext,
} from '@setu-ts/common';
import { MockServiceRegistry } from '@setu-ts/testing';
import { jsonSchema } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { AgentRunsPlugin } from '../../src/index.ts';
import { definition, harness } from '../fixtures/harness.ts';

function transactionalDefinition() {
  return definition({
    tools: { act: { inputSchema: jsonSchema({}), execute: () => 'ok' } },
    transactionalTools: ['act'],
  });
}

const REFUSAL =
  `Agent runs: definition 'demo' names 'act' in 'transactionalTools'. ` +
  'Register IdempotencyPlugin with a transactional store (transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } }, or register a scheduler) before this plugin.';

describe('AgentRunsPlugin', () => {
  it.each(['plain plugin', 'missing member', 'absent'])(
    'refuses startup with %s when a definition names a transactional tool',
    async (kind) => {
      const idempotency =
        kind === 'plain plugin'
          ? IdempotencyPlugin()
          : kind === 'missing member'
            ? {
                name: 'old-idempotency',
                version: '1',
                provides: [CAPABILITIES.IDEMPOTENCY],
                register(ctx: IPluginContext) {
                  ctx.services.register(CAPABILITIES.IDEMPOTENCY, {} as IIdempotencyService);
                },
              }
            : undefined;
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          DatabasePlugin({ type: 'memory' }),
          ...(idempotency === undefined ? [] : [idempotency]),
          AgentRunsPlugin({
            store: createDatabaseAgentRunStore(),
            definitions: [transactionalDefinition()],
          }),
        ],
      });
      try {
        await expect(app.start()).rejects.toThrow(REFUSAL);
        expect(app.services.has(CAPABILITIES.AGENT_RUNS)).toBe(false);
      } finally {
        await app.stop();
      }
    },
  );
  it('runs a plain tool through the plugin with no idempotency service registered', async () => {
    let calls = 0;
    const model = new MockLanguageModelV4({
      doStream: () =>
        Promise.resolve({
          stream: new ReadableStream({
            start(c) {
              if (calls++ === 0) {
                c.enqueue({ type: 'stream-start', warnings: [] });
                c.enqueue({ type: 'tool-call', toolCallId: 'c', toolName: 'act', input: '{}' });
                c.enqueue({
                  type: 'finish',
                  finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
                  usage: {
                    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 1, text: 1, reasoning: 0 },
                  },
                });
              } else {
                c.enqueue({ type: 'stream-start', warnings: [] });
                c.enqueue({ type: 'text-start', id: 't' });
                c.enqueue({ type: 'text-delta', id: 't', delta: 'done' });
                c.enqueue({ type: 'text-end', id: 't' });
                c.enqueue({
                  type: 'finish',
                  finishReason: { unified: 'stop', raw: 'stop' },
                  usage: {
                    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 1, text: 1, reasoning: 0 },
                  },
                });
              }
              c.close();
            },
          }),
        }),
    });
    const execute = vi.fn(() => 'effect');
    let captured: IAgentRunStore | undefined;
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({ type: 'memory' }),
        AgentRunsPlugin({
          store: (services) => {
            captured = createDatabaseAgentRunStore()(services);
            return captured;
          },
          definitions: [
            definition({
              model: () => model,
              maxSteps: 2,
              tools: { act: { inputSchema: jsonSchema({ type: 'object' }), execute } },
            }),
          ],
          sweepIntervalMs: 0,
        }),
      ],
    });
    try {
      await app.start();
      expect(app.services.has(CAPABILITIES.IDEMPOTENCY)).toBe(false);
      const service = app.services.get<IAgentRunService>(CAPABILITIES.AGENT_RUNS);
      const { runId } = await service.startAs({ tenantId: 'tenant', principalId: 'user' }, 'demo', {
        messages: [{ role: 'user', content: 'hi' }],
      });
      let status: string | undefined;
      for (let attempt = 0; attempt < 200 && status !== 'completed'; attempt++) {
        status = (await captured?.get(runId))?.status;
        if (status !== 'completed') await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(status).toBe('completed');
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      await app.stop();
    }
  });
  it('runs the sweep timer and masks its error with or without a logger', async () => {
    const h = await harness();
    try {
      for (const hasLogger of [false, true]) {
        const services = new MockServiceRegistry();
        services.register(CAPABILITIES.IDEMPOTENCY, h.deps.idempotency);
        const warn = vi.fn();
        const logger = {
          trace: vi.fn(),
          debug: vi.fn(),
          info: vi.fn(),
          warn,
          error: vi.fn(),
          fatal: vi.fn(),
          child() {
            return this;
          },
          level: 'info' as const,
        };
        if (hasLogger) services.register(CAPABILITIES.LOGGER, logger);
        const closes: (() => void | Promise<void>)[] = [];
        await AgentRunsPlugin({
          store: h.store,
          definitions: [definition()],
          background: () => {},
        }).register({
          ...h.pluginContext,
          runtime: h.runtime,
          services,
          lifecycle: {
            ...h.pluginContext.lifecycle,
            onShutdown: () => {},
            onClose: (fn) => {
              closes.push(fn);
            },
          },
        });
        const service = services.get<IAgentRunService>(CAPABILITIES.AGENT_RUNS);
        vi.spyOn(service, 'sweep').mockRejectedValue(new Error('private'));
        h.fire(5000);
        for (let n = 0; n < 10; n++) await Promise.resolve();
        expect(warn).toHaveBeenCalledTimes(hasLogger ? 1 : 0);
        for (const close of closes) await close();
        expect(h.timers.size).toBe(0);
      }
    } finally {
      await h.close();
    }
  });
  it('validates every numeric option and package identity synchronously', () => {
    const store = createDatabaseAgentRunStore();
    const base = { store, definitions: [definition()] };
    for (const key of [
      'leaseMs',
      'maxClockSkewMs',
      'sweepIntervalMs',
      'sweepBatch',
      'retentionMs',
      'flushIntervalMs',
      'flushChunks',
      'maxLogBytes',
      'pollIntervalMs',
      'maxInputBytes',
      'maxCrashes',
    ])
      for (const value of [NaN, Infinity, -1, 0.5])
        expect(() => AgentRunsPlugin({ ...base, [key]: value })).toThrow();
    for (const input of [
      null,
      {},
      { ...base, definitions: [] },
      { ...base, definitions: [definition(), definition()] },
      { ...base, store: {} },
      { ...base, background: false },
      { ...base, leaseMs: 2 },
      { ...base, maxClockSkewMs: 60001 },
    ])
      expect(() => AgentRunsPlugin(input as never)).toThrow();
    const plugin = AgentRunsPlugin(base);
    expect(plugin.provides).toEqual([CAPABILITIES.AGENT_RUNS]);
    expect(plugin.dependencies).toEqual([CAPABILITIES.RUNTIME]);
    expect(plugin.optionalDependencies).toEqual(
      expect.arrayContaining([CAPABILITIES.LOGGER, CAPABILITIES.IDEMPOTENCY]),
    );
  });
  it('leaves a run ready when the app stops during a model call', async () => {
    const model = new MockLanguageModelV4({
      doStream: () => Promise.resolve({ stream: new ReadableStream() }),
    });
    let captured: IAgentRunStore | undefined;
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({ type: 'memory' }),
        AgentRunsPlugin({
          store: (services) => {
            captured = createDatabaseAgentRunStore()(services);
            return captured;
          },
          definitions: [definition({ model: () => model, maxSteps: 2 })],
          sweepIntervalMs: 0,
        }),
      ],
    });
    try {
      await app.start();
      const service = app.services.get<IAgentRunService>(CAPABILITIES.AGENT_RUNS);
      const { runId } = await service.startAs({ tenantId: 'tenant', principalId: 'user' }, 'demo', {
        messages: [{ role: 'user', content: 'hi' }],
      });
      let held = false;
      for (let attempt = 0; attempt < 200 && !held; attempt++) {
        held = (await captured?.get(runId))?.leaseOwner !== '';
        if (!held) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(held).toBe(true);
      // The database is closed after the stop, so read what the last write returned.
      const update = vi.spyOn(captured!, 'update');
      await app.stop();
      expect(await update.mock.results.at(-1)?.value).toMatchObject({
        id: runId,
        status: 'ready',
        leaseOwner: '',
        leaseUntil: 0,
        crashes: 0,
      });
    } finally {
      await app.stop();
    }
  });
  it('registers a real store and SDK; close clears the interval', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({ type: 'memory' }),
        IdempotencyPlugin({
          transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } },
        }),
        AgentRunsPlugin({ store: createDatabaseAgentRunStore(), definitions: [definition()] }),
      ],
    });
    try {
      await app.start();
      expect(app.services.get<IAgentRunService>(CAPABILITIES.AGENT_RUNS)).toHaveProperty('start');
    } finally {
      await app.stop();
    }
  });
  it('registers close before verify and handles store refusal', async () => {
    const h = await harness();
    try {
      const verify = vi.spyOn(h.store, 'verify').mockRejectedValue(new Error('unsupported'));
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          {
            name: 'idem',
            version: '1',
            provides: [CAPABILITIES.IDEMPOTENCY],
            register(ctx) {
              ctx.services.register(CAPABILITIES.IDEMPOTENCY, h.deps.idempotency);
            },
          },
          AgentRunsPlugin({ store: h.store, definitions: [definition()], sweepIntervalMs: 0 }),
        ],
      });
      await expect(app.start()).rejects.toThrow('unsupported');
      await app.stop();
      expect(verify).toHaveBeenCalledOnce();
    } finally {
      await h.close();
    }
  });
});
