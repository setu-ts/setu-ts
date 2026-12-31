import { describe, it, expect, vi } from 'vitest';
import { MockLanguageModelV4 } from 'ai/test';
import { jsonSchema, tool } from 'ai';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CAPABILITIES } from '@setu-ts/common';
import type { IAgentRunService } from '@setu-ts/common';
import { AgentRunsPlugin } from '../../src/index.ts';
import { definition, harness, loadAi } from '../fixtures/harness.ts';

/** A model that asks for the tool `act`, which waits for an approval. */
const model = () =>
  new MockLanguageModelV4({
    doStream: () =>
      Promise.resolve({
        stream: new ReadableStream({
          start(c) {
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
            c.close();
          },
        }),
      }),
  });

describe('stopping while onApprovalPending is still running', () => {
  it('ends within hookTimeoutMs, names the plugin and still runs the later hooks', async () => {
    const h = await harness(definition(), await loadAi());
    const closed = vi.fn();
    const pending = vi.fn(() => new Promise<never>(() => {}));
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        { name: 'neighbour', version: '1', register: (ctx) => ctx.lifecycle.onClose(closed) },
        AgentRunsPlugin({
          store: h.store,
          definitions: [
            definition({
              model,
              tools: {
                act: tool({ inputSchema: jsonSchema({}), needsApproval: true, execute: () => 1 }),
              },
            }),
          ],
          onApprovalPending: pending,
          sweepIntervalMs: 0,
        }),
      ],
    });
    app.router.post('/runs', async (ctx) =>
      ctx.response.json(
        await ctx.services
          .get<IAgentRunService>(CAPABILITIES.AGENT_RUNS)
          .start(ctx, 'demo', { messages: [{ role: 'user', content: 'Hi' }] }),
      ),
    );
    try {
      await app.start({ hookTimeoutMs: 50 });
      const created = await app.fetch(new Request('http://localhost/runs', { method: 'POST' }));
      const { runId } = (await created.json()) as { runId: string };
      await vi.waitFor(() => expect(pending).toHaveBeenCalledOnce());

      const before = performance.now();
      await expect(app.stop()).rejects.toThrow(/agent-runs.* shutdown hook timed out after 50 ms/);

      expect(performance.now() - before).toBeLessThan(5_000);
      expect(closed).toHaveBeenCalledOnce();
      // The run keeps its open approval for the next start.
      expect(await h.store.get(runId)).toMatchObject({ status: 'waiting', leaseOwner: '' });
    } finally {
      await h.close();
    }
  });
});
