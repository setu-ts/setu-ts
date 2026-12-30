/**
 * Integration tests for the wire shape of list fields: a query field that
 * takes a list receives every value the request sent, even one, and a form
 * field that takes a list but was present once arrives as a one-item list.
 *
 * The list fields are read once when the middleware is built (`z.array`,
 * unions of arrays, and the `maybe` unions); everything else keeps the wire
 * shape it always had.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { validatedStateKey } from '@setu-ts/common';

import { ValidationPlugin, validateBody, validateQuery } from '../../src/index.ts';

/** An application with the plugin and one query route reading the validated value. */
async function queryApp(schema: unknown): Promise<IKernelApplication> {
  const app = createApplication({ plugins: [RuntimePlugin(), ValidationPlugin()] });
  await app.start();
  app.router.get('/search', {
    middleware: [validateQuery(schema)],
    handler: (ctx) => ctx.response.json(ctx.state.get(validatedStateKey('query'))),
  });
  return app;
}

/** An application with the plugin and one form route reading the validated value. */
async function formApp(schema: unknown): Promise<IKernelApplication> {
  const app = createApplication({ plugins: [RuntimePlugin(), ValidationPlugin()] });
  await app.start();
  app.router.post('/submit', {
    middleware: [validateBody(schema, { forms: true })],
    handler: (ctx) => ctx.response.json(ctx.state.get(validatedStateKey('body'))),
  });
  return app;
}

/** Drives a URL and answers the validated value the handler echoed. */
async function readQuery(app: IKernelApplication, search: string): Promise<unknown> {
  const response = await app.fetch(new Request(`http://localhost/search${search}`));
  expect(response.status, search).toBe(200);
  return response.json();
}

/** Posts a urlencoded body and answers the validated value the handler echoed. */
async function readForm(app: IKernelApplication, body: string): Promise<unknown> {
  const response = await app.fetch(
    new Request('http://localhost/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    }),
  );
  expect(response.status, body).toBe(200);
  return response.json();
}

describe('query list fields', () => {
  it('gives a list field every value, even one', async () => {
    const app = await queryApp(z.object({ tag: z.array(z.string()) }));
    try {
      expect(await readQuery(app, '?tag=a&tag=b')).toEqual({ tag: ['a', 'b'] });
      expect(await readQuery(app, '?tag=a')).toEqual({ tag: ['a'] });
    } finally {
      await app.stop();
    }
  });

  it('gives a union of only lists the same treatment', async () => {
    const app = await queryApp(
      z.object({ value: z.union([z.array(z.string()), z.tuple([z.string()])]) }),
    );
    try {
      expect(await readQuery(app, '?value=one')).toEqual({ value: ['one'] });
    } finally {
      await app.stop();
    }
  });

  it('lists a maybe field only when the key was repeated', async () => {
    const app = await queryApp(z.object({ value: z.union([z.array(z.string()), z.string()]) }));
    try {
      expect(await readQuery(app, '?value=a&value=b')).toEqual({ value: ['a', 'b'] });
      expect(await readQuery(app, '?value=a')).toEqual({ value: 'a' });
    } finally {
      await app.stop();
    }
  });

  it('keeps a non-list field on the single value the query carries', async () => {
    const app = await queryApp(z.object({ tag: z.array(z.string()).optional(), page: z.string() }));
    try {
      expect(await readQuery(app, '?page=2&tag=a&tag=b')).toEqual({
        page: '2',
        tag: ['a', 'b'],
      });
      expect(await readQuery(app, '?page=2')).toEqual({ page: '2' });
    } finally {
      await app.stop();
    }
  });

  it('never writes to ctx.query', async () => {
    const app = createApplication({ plugins: [RuntimePlugin(), ValidationPlugin()] });
    await app.start();
    let seen: unknown;
    app.router.get('/search', {
      middleware: [validateQuery(z.object({ tag: z.array(z.string()) }))],
      handler: (ctx) => {
        seen = ctx.query;
        return ctx.response.json(ctx.state.get(validatedStateKey('query')));
      },
    });
    try {
      const response = await app.fetch(new Request('http://localhost/search?tag=a&tag=b'));
      expect(response.status).toBe(200);
      expect(seen).toEqual({ tag: 'b' });
    } finally {
      await app.stop();
    }
  });

  it('stays on ctx.query itself when the schema has no list fields', async () => {
    const app = createApplication({ plugins: [RuntimePlugin(), ValidationPlugin()] });
    await app.start();
    let seen: unknown;
    app.router.get('/search', {
      middleware: [validateQuery(z.object({ page: z.string() }))],
      handler: (ctx) => {
        seen = ctx.query;
        return ctx.response.json(ctx.state.get(validatedStateKey('query')));
      },
    });
    try {
      const response = await app.fetch(new Request('http://localhost/search?page=1'));
      expect(response.status).toBe(200);
      // The validated value is the query record itself, unchanged.
      expect(seen).toEqual({ page: '1' });
    } finally {
      await app.stop();
    }
  });

  it('keeps the query target unchanged for a schema the reader cannot read', async () => {
    const duckTyped = {
      safeParse(data: unknown) {
        return { success: true as const, data };
      },
    };
    const app = await queryApp(duckTyped);
    try {
      // Control: without list fields a repeated key carries its last value.
      expect(await readQuery(app, '?tag=a&tag=b')).toEqual({ tag: 'b' });
    } finally {
      await app.stop();
    }
  });
});

describe('form list fields', () => {
  it('makes a list field present once a one-item list', async () => {
    const app = await formApp(z.object({ tag: z.array(z.string()) }));
    try {
      expect(await readForm(app, 'tag=a')).toEqual({ tag: ['a'] });
      expect(await readForm(app, 'tag=a&tag=b')).toEqual({ tag: ['a', 'b'] });
    } finally {
      await app.stop();
    }
  });

  it('leaves every other field as the form carried it', async () => {
    const app = await formApp(
      z.object({
        tag: z.array(z.string()).optional(),
        name: z.string(),
        value: z.union([z.array(z.string()), z.string()]),
      }),
    );
    try {
      expect(await readForm(app, 'name=Ada&value=a')).toEqual({
        name: 'Ada',
        value: 'a',
      });
      expect(await readForm(app, 'name=Ada&value=a&value=b&tag=x')).toEqual({
        name: 'Ada',
        value: ['a', 'b'],
        tag: ['x'],
      });
    } finally {
      await app.stop();
    }
  });
});
