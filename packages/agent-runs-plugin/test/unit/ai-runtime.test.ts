import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
describe('guarded AI loader', () => {
  it('exposes the SDK asSchema seam', async () => {
    const { loadAi } = await import('../../src/runtime/ai-runtime.ts');
    const ai = await loadAi();
    expect(typeof ai.asSchema).toBe('function');
    expect(await ai.asSchema(z.object({ at: z.string() })).jsonSchema).toMatchObject({
      type: 'object',
    });
  });
  it('accepts model messages and refuses other shapes', async () => {
    const { loadAi } = await import('../../src/runtime/ai-runtime.ts');
    const ai = await loadAi();
    expect(ai.isModelMessage({ role: 'user', content: 'hi' })).toBe(true);
    expect(
      ai.isModelMessage({
        role: 'user',
        content: [
          { type: 'text', text: 'hi' },
          { type: 'file', data: 'data:image/png;base64,AA==', mediaType: 'image/png' },
        ],
      }),
    ).toBe(true);
    expect(ai.isModelMessage({ role: 'user' })).toBe(false);
    expect(ai.isModelMessage({ id: 'm', role: 'user', parts: [] })).toBe(false);
    // A system message is one for the SDK; `inputMessages` refuses it before.
    expect(ai.isModelMessage({ role: 'system', content: 's' })).toBe(true);
    expect(ai.isModelMessage(null)).toBe(false);
  });
  it('names the missing peer and loading package and keeps cause', async () => {
    vi.doMock('ai', () => {
      throw new Error('load failed');
    });
    try {
      const { loadAi } = await import('../../src/runtime/ai-runtime.ts');
      await expect(loadAi()).rejects.toMatchObject({
        name: 'OptionalDependencyUnavailableError',
        dependency: 'ai',
        cause: expect.any(Error),
      });
      await expect(loadAi()).rejects.toThrow('@setu-ts/agent-runs-plugin');
    } finally {
      vi.doUnmock('ai');
      vi.resetModules();
    }
  });
});
