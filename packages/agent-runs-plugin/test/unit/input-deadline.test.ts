import { describe, expect, it, vi } from 'vitest';
import { jsonSchema } from 'ai';
import { failureLogger, harness, definition, fakeAi, row, MESSAGES } from '../fixtures/harness.ts';
import { claim, RunHandOver } from '../../src/lease/lease.ts';
import { checkInputs } from '../../src/loop/tool-input.ts';
import type { AgentRunDefinition } from '../../src/index.ts';

const TOOL_MS = 77;
const HOLDERS = ['the input check', 'a function in approval.tools', 'needsApproval'] as const;

/** A run with one call, whose named function hangs until `release` is called. */
async function hanging(holder: (typeof HOLDERS)[number], toolMs?: number) {
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let hang = true;
  const hold = async <T>(value: T): Promise<T> => {
    reached.resolve();
    if (hang) await gate.promise;
    return value;
  };
  const execute = vi.fn(() => 'ran');
  const h = await harness(
    definition({
      maxSteps: 1,
      ...(toolMs === undefined ? {} : { timeouts: { toolMs } }),
      tools: {
        act: {
          inputSchema: jsonSchema(
            {},
            {
              validate: (value: unknown) => {
                const result = { success: true as const, value };
                return holder === 'the input check' ? hold(result) : result;
              },
            },
          ),
          ...(holder === 'needsApproval' ? { needsApproval: () => hold(false) } : {}),
          execute,
        },
      } as unknown as NonNullable<AgentRunDefinition['tools']>,
      ...(holder === 'a function in approval.tools'
        ? { approval: { tools: { act: () => hold(false) } } }
        : {}),
    }),
    fakeAi([
      {
        messages: [
          {
            role: 'assistant',
            content: [{ type: 'tool-call', toolCallId: 'c', toolName: 'act', input: {} }],
          },
        ],
        finishReason: 'tool-calls',
        usage: {},
      },
    ]),
  );
  const logger = failureLogger();
  Object.assign(h.deps, { logger });
  const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
  await reached.promise;
  return {
    h,
    runId,
    execute,
    logger,
    release: () => {
      hang = false;
      gate.resolve();
    },
  };
}

describe('timeouts.toolMs before a tool runs', () => {
  it('gives up on an input check as a tool error', async () => {
    const { h, runId, execute, logger, release } = await hanging('the input check', TOOL_MS);
    try {
      h.fire(TOOL_MS);
      await h.settle();
      const run = (await h.store.get(runId))!;
      expect(run).toMatchObject({ status: 'completed', error: null, toolTimeouts: 0 });
      expect(JSON.stringify(await h.store.entries(run))).toContain('Agent tool failed.');
      expect(execute).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith('Agent tool failed.', {
        definition: 'demo',
        tool: 'act',
        error: 'CallTimeout',
      });
    } finally {
      release();
      await h.close();
    }
  });

  it.each(['a function in approval.tools', 'needsApproval'] as const)(
    'fails the run when %s takes longer, and retry() asks again',
    async (holder) => {
      const { h, runId, execute, release } = await hanging(holder, TOOL_MS);
      try {
        h.fire(TOOL_MS);
        await h.settle();
        expect(await h.store.get(runId)).toMatchObject({
          status: 'failed',
          error: 'execution-failed',
          toolTimeouts: 0,
        });
        expect(execute).not.toHaveBeenCalled();
        release();
        await h.service.retry(h.ctx(), runId);
        await h.settle();
        expect((await h.store.get(runId))?.status).toBe('completed');
        expect(execute).toHaveBeenCalledOnce();
      } finally {
        release();
        await h.close();
      }
    },
  );

  it.each(HOLDERS)('sets no time for %s without toolMs', async (holder) => {
    const { h, runId, execute, release } = await hanging(holder);
    try {
      expect([...h.timers.values()].every((timer) => timer.interval || timer.ms === 100)).toBe(
        true,
      );
      release();
      await h.settle();
      expect((await h.store.get(runId))?.status).toBe('completed');
      expect(execute).toHaveBeenCalledOnce();
    } finally {
      release();
      await h.close();
    }
  });

  it.each(HOLDERS)('a cancel ends a run that waits for %s', async (holder) => {
    const { h, runId, execute, release } = await hanging(holder, TOOL_MS);
    try {
      await h.service.cancel(h.ctx(), runId);
      await h.settle();
      expect((await h.store.get(runId))?.status).toBe('cancelled');
      expect(execute).not.toHaveBeenCalled();
    } finally {
      release();
      await h.close();
    }
  });

  it.each(HOLDERS)('a clean stop hands a run over that waits for %s', async (holder) => {
    const { h, runId, execute, release } = await hanging(holder, TOOL_MS);
    try {
      await h.service.drain();
      const run = (await h.store.get(runId))!;
      expect(run).toMatchObject({ status: 'ready', leaseOwner: '' });
      expect((await h.store.entries(run)).map((entry) => entry.kind)).toEqual(['model']);
      expect(execute).not.toHaveBeenCalled();
    } finally {
      release();
      await h.close();
    }
  });

  it('ends with the reason of the holder, not as a failed check, when the run is stopped', async () => {
    const h = await harness();
    try {
      await h.store.create(row());
      const lease = (await claim(h.store, h.runtime, row(), 'A', 30000, 0))!;
      const reached = Promise.withResolvers<void>();
      const validate = () => {
        reached.resolve();
        return new Promise<never>(() => {});
      };
      const checked = checkInputs(
        h.deps.ai,
        definition({
          tools: { act: { inputSchema: jsonSchema({}, { validate }), execute: () => 'ran' } },
        }),
        [{ toolCallId: 'c', toolName: 'act', input: {} }],
        lease,
      );
      await reached.promise;
      const reason = new RunHandOver();
      lease.controller.abort(reason);
      await expect(checked).rejects.toBe(reason);
      lease.stop();
    } finally {
      await h.close();
    }
  });
});
