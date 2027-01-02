import { describe, expect, it, vi } from 'vitest';
import { mcpToolMetadataOf } from '@setu-ts/common';
import { createTestContext } from '@setu-ts/testing';
import { mcpTool } from '../../src/index.ts';

describe('a valid tool marker', () => {
  it.each([
    undefined,
    { name: 'read', description: 'Read', title: 'Item', repeatable: true },
    { name: 'read', description: 'Read', readOnly: true, destructive: false },
    { name: 'read', description: 'Read', readOnly: false, destructive: true },
  ] as const)('passes through once and carries metadata %j', async (meta) => {
    const middleware = mcpTool(meta);
    const next = vi.fn(() => Promise.resolve());
    await middleware(createTestContext(), next);
    expect(next).toHaveBeenCalledOnce();
    expect(mcpToolMetadataOf(middleware)).toEqual(meta ?? {});
  });
});

describe('an unusable tool marker', () => {
  it.each([
    [{ readOnly: 'yes' }, 'MCP readOnly must be true or false when present; received a string.'],
    [{ readOnly: 1 }, 'MCP readOnly must be true or false when present; received a number.'],
    [
      { destructive: 'yes' },
      'MCP destructive must be true or false when present; received a string.',
    ],
    [{ destructive: null }, 'MCP destructive must be true or false when present; received null.'],
  ] as const)('is refused by name: %j', (meta, message) => {
    expect(() => mcpTool(meta as unknown as Parameters<typeof mcpTool>[0])).toThrow(message);
  });

  it('refuses a promise instead of branding an unreadable marker', () => {
    expect(() =>
      mcpTool(Promise.resolve({ name: 'p' }) as unknown as Parameters<typeof mcpTool>[0]),
    ).toThrow('Invalid MCP tool metadata; received a promise.');
  });

  it('refuses a non-string name', () => {
    expect(() => mcpTool({ name: 42 as unknown as string, description: 'Read' })).toThrow(
      'Invalid MCP tool name; received a number.',
    );
  });

  it('leaves a well-typed value that breaks a rule to discovery', () => {
    // Discovery's refusal names the route; `mcpTool` cannot.
    expect(() => mcpTool({ name: 'bad name', description: ' ' })).not.toThrow();
  });
});
