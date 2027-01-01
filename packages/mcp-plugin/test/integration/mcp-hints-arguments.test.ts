import { it, expect } from 'vitest';
import { z } from 'zod-v4';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { ValidationPlugin, validateBody, validateQuery } from '@setu-ts/validation-plugin';
import { McpPlugin, mcpTool } from '../../src/index.ts';
import { clientFor } from './app.ts';

async function build() {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      ValidationPlugin(),
      McpPlugin({
        tools: [
          { name: 'read', description: 'Read', route: { method: 'GET', path: '/items/:id' } },
          {
            name: 'danger',
            description: 'Danger',
            route: { method: 'GET', path: '/danger/:id' },
            destructive: true,
          },
          {
            name: 'write',
            description: 'Write',
            route: { method: 'POST', path: '/write/:id' },
            repeatable: true,
          },
          {
            name: 'readwrite',
            description: 'Read-write',
            route: { method: 'POST', path: '/readwrite/:id' },
            readOnly: true,
          },
          { name: 'search', description: 'Search', route: { method: 'GET', path: '/search' } },
        ],
      }),
    ],
  });
  app.router.get('/items/:id', {
    schema: { security: [] },
    handler: (ctx) => ctx.response.json({ id: ctx.params.id }),
  });
  app.router.get('/danger/:id', {
    schema: { security: [] },
    handler: (ctx) => ctx.response.json({ id: ctx.params.id }),
  });
  app.router.post('/write/:id', {
    schema: { security: [] },
    middleware: [validateBody(z.object({ name: z.string() }))],
    handler: (ctx) => ctx.response.json({ id: ctx.params.id }),
  });
  app.router.post('/readwrite/:id', {
    schema: { security: [] },
    middleware: [validateBody(z.object({ name: z.string() }))],
    handler: (ctx) => ctx.response.json({ id: ctx.params.id }),
  });
  app.router.get('/search', {
    schema: { security: [] },
    middleware: [validateQuery(z.object({ q: z.string() }))],
    handler: (ctx) => ctx.response.json({ q: ctx.query.q ?? null }),
  });
  app.router.get('/marked/:id', {
    schema: { security: [] },
    middleware: [mcpTool({ name: 'marked', description: 'Marked', destructive: true })],
    handler: (ctx) => ctx.response.json({ id: ctx.params.id }),
  });
  await app.start();
  return app;
}

it('advertises hint annotations in a real tools/list for both declaration styles', async () => {
  const app = await build();
  const { client } = await clientFor(app);
  try {
    const byName = new Map(
      (await client.listTools()).tools.map((tool) => [tool.name, tool.annotations]),
    );
    expect(byName.get('read')).toEqual({ readOnlyHint: true, idempotentHint: true });
    expect('destructiveHint' in (byName.get('read') ?? {})).toBe(false);
    expect(byName.get('danger')).toEqual({
      readOnlyHint: false,
      idempotentHint: true,
      destructiveHint: true,
    });
    expect(byName.get('write')).toEqual({ readOnlyHint: false, idempotentHint: true });
    expect(byName.get('readwrite')).toEqual({ readOnlyHint: true, idempotentHint: true });
    expect(byName.get('marked')).toEqual({
      readOnlyHint: false,
      idempotentHint: true,
      destructiveHint: true,
    });
    expect(byName.get('search')).toEqual({ readOnlyHint: true, idempotentHint: true });
  } finally {
    await client.close();
    await app.stop();
  }
});

it('names bad arguments in a real tools/call and keeps sent values out', async () => {
  const app = await build();
  const { client } = await clientFor(app);
  const text = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError).toBe(true);
    const content = result.content as { type: string; text: string }[];
    return content[0]!.text;
  };
  try {
    expect(await text('read', { id: { secret: 'SECRET123' } })).toBe(
      'The argument "id" cannot be used: expected text, a number or a boolean.',
    );
    expect(await text('read', { id: '' })).toBe(
      'The argument "id" cannot be used: expected text that is not empty, "." or "..".',
    );
    expect(await text('read', { id: '..' })).toBe(
      'The argument "id" cannot be used: expected text that is not empty, "." or "..".',
    );
    expect(await text('read', {})).toBe(
      'The argument "id" cannot be used: expected a value; it is required.',
    );
    expect(await text('read', { id: 'x', extra: 1 })).toBe('The tool has no argument "extra".');
    expect(await text('read', { id: 'x', ['x'.repeat(70)]: 1 })).toBe(
      `The tool has no argument "${'x'.repeat(64)}".`,
    );
    const queryObject = await text('search', { q: { secret: 'SECRET123' } });
    expect(queryObject).toBe(
      'The argument "q" cannot be used: expected text, a number, a boolean or a list of them.',
    );
    expect(queryObject).not.toContain('SECRET123');
    expect(await text('search', { q: ['ok', { secret: 'SECRET123' }] })).toBe(
      'The argument "q" cannot be used: expected text, a number, a boolean or a list of them.',
    );
    const pathObject = await client.callTool({
      name: 'read',
      arguments: { id: { secret: 'SECRET123' } },
    });
    expect(JSON.stringify(pathObject)).not.toContain('SECRET123');
    expect(
      (await client.callTool({ name: 'read', arguments: { id: 42 } })).isError,
    ).toBeUndefined();
    expect(
      (await client.callTool({ name: 'read', arguments: { id: true } })).isError,
    ).toBeUndefined();
    expect(
      (await client.callTool({ name: 'search', arguments: { q: 'hello' } })).isError,
    ).toBeUndefined();
    expect(
      (await client.callTool({ name: 'search', arguments: { q: ['hello'] } })).isError,
    ).toBeUndefined();
    // A `null` query argument is left out, so the required parameter is
    // missing and the route refuses by name; it never reaches the route as
    // the text "null".
    expect(await text('search', { q: null })).toContain('q');
  } finally {
    await client.close();
    await app.stop();
  }
});
