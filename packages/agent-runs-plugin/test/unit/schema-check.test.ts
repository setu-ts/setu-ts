import { describe, it, expect } from 'vitest';
import { jsonSchema } from 'ai';
import type { ToolSet } from 'ai';
import { z } from 'zod';
import { AgentRunDefinitionError, CAPABILITIES } from '@setu-ts/common';
import { MockServiceRegistry } from '@setu-ts/testing';
import { AgentRunsPlugin } from '../../src/index.ts';
import type { AgentRunDefinition } from '../../src/index.ts';
import { definition, harness } from '../fixtures/harness.ts';

async function attempt(def: AgentRunDefinition) {
  const h = await harness();
  const services = new MockServiceRegistry();
  services.register(CAPABILITIES.IDEMPOTENCY, h.deps.idempotency);
  const register = () =>
    AgentRunsPlugin({ store: h.store, definitions: [def], sweepIntervalMs: 0 }).register({
      ...h.pluginContext,
      runtime: h.runtime,
      services,
      lifecycle: { ...h.pluginContext.lifecycle, onShutdown: () => {}, onClose: () => {} },
    });
  return { h, services, register };
}

describe('AgentRunsPlugin tool schema check', () => {
  it('refuses a start whose tool schema cannot be described', async () => {
    const { h, register } = await attempt(
      definition({
        tools: {
          act: { inputSchema: z.object({ at: z.coerce.date() }), execute: () => null },
        },
      }),
    );
    try {
      let caught: unknown;
      try {
        await register();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AgentRunDefinitionError);
      expect((caught as Error).message).toContain("'demo'");
      expect((caught as Error).message).toContain("'act'");
      expect((caught as Error).cause).toBeInstanceOf(Error);
    } finally {
      await h.close();
    }
  });
  it('starts with an iso datetime, a JSON Schema and a lazy schema', async () => {
    for (const inputSchema of [
      z.object({ at: z.iso.datetime() }),
      jsonSchema({ type: 'object', properties: { at: { type: 'string' } } }),
      z.lazy(() => z.object({ at: z.string() })),
    ]) {
      const { h, services, register } = await attempt(
        definition({ tools: { act: { inputSchema, execute: () => null } } }),
      );
      try {
        await expect(register()).resolves.toBeUndefined();
        expect(services.has(CAPABILITIES.AGENT_RUNS)).toBe(true);
      } finally {
        await h.close();
      }
    }
  });
  it('skips provider tools', async () => {
    const providerTool = {
      type: 'provider',
      id: 'acme.search',
      args: {},
      isProviderExecuted: false,
      inputSchema: z.object({ at: z.coerce.date() }),
      execute: () => null,
    };
    const { h, services, register } = await attempt(
      definition({ tools: { search: providerTool } as unknown as ToolSet }),
    );
    try {
      await expect(register()).resolves.toBeUndefined();
      expect(services.has(CAPABILITIES.AGENT_RUNS)).toBe(true);
    } finally {
      await h.close();
    }
  });
});
