import { it, expect, vi } from 'vitest';
import { mcpToolMetadataOf } from '@setu-ts/common';
import { createTestContext } from '@setu-ts/testing';
import { mcpTool } from '../../src/index.ts';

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

it.each([
  { readOnly: 'yes' },
  { readOnly: 1 },
  { destructive: 'yes' },
  { destructive: null },
] as const)('reads a marker with ill-typed hint %j as absent', (meta) => {
  expect(
    mcpToolMetadataOf(mcpTool(meta as unknown as Parameters<typeof mcpTool>[0])),
  ).toBeUndefined();
});
