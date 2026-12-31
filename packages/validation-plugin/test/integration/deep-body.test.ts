/**
 * Integration tests for a body nested so deeply that the schema overflows the
 * stack: the middleware answers 400 with one issue naming the depth, measured
 * iteratively from the raw body, and rethrows the same error when a shallower
 * body overflows, because that overflow is the application's own rule.
 *
 * The bodies are sent as text, since a 5,000-level JSON text cannot be built
 * by stringifying the object it describes.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { validatedStateKey } from '@setu-ts/common';

import { ValidationPlugin, validateBody } from '../../src/index.ts';
import { formJson } from '../../src/zod/index.ts';
import { defaultFormatter } from '../../src/formatters/default-formatter.ts';
import { ValidationService } from '../../src/services/validation-service.ts';
import { createValidationMiddleware } from '../../src/middleware/validation-middleware.ts';
import { createFakeContext } from '../fixtures/fake-runtime.ts';

/** A recursive Zod schema: a node is a name with optional child nodes. */
interface TreeNode {
  readonly name?: string | undefined;
  readonly children?: readonly TreeNode[] | undefined;
}
const nodeSchema: z.ZodType<TreeNode> = z.lazy(() =>
  z.object({
    name: z.string().optional(),
    children: z.array(nodeSchema).optional(),
  }),
);

/** Builds the JSON TEXT of a body nested `levels` deep. */
function deepBodyText(levels: number): string {
  let text = '{}';
  for (let level = 0; level < levels; level += 1) {
    text = `{"name":"n","children":[${text}]}`;
  }
  return text;
}

/** An application whose one route validates a body with the recursive schema. */
async function treeApp(): Promise<IKernelApplication> {
  const app = createApplication({ plugins: [RuntimePlugin(), ValidationPlugin()] });
  await app.start();
  app.router.post('/tree', {
    middleware: [validateBody(nodeSchema)],
    handler: (ctx) =>
      ctx.response.json({
        depth: true,
        value: ctx.state.get(validatedStateKey('body')) !== undefined,
      }),
  });
  return app;
}

/** Posts a JSON text body and answers the response. */
function post(app: IKernelApplication, body: string): Promise<Response> {
  return app.fetch(
    new Request('http://localhost/tree', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    }),
  );
}

describe('a body nested too deeply for the schema', () => {
  it('answers 400 with one depth issue at 5,000 levels', async () => {
    const app = await treeApp();
    try {
      const response = await post(app, deepBodyText(5_000));
      expect(response.status).toBe(400);
      const body = (await response.json()) as {
        message: string;
        errors: readonly { field: string; message: string }[];
      };
      expect(body.errors).toEqual([
        { field: '', message: 'The request body is nested too deeply.', location: 'body' },
      ]);
      expect(body.message).toBe('Validation failed with 1 issue(s).');
    } finally {
      await app.stop();
    }
  });

  it('answers 400 with one depth issue at 20,000 levels', async () => {
    const app = await treeApp();
    try {
      const response = await post(app, deepBodyText(20_000));
      expect(response.status).toBe(400);
      const body = (await response.json()) as {
        errors: readonly { field: string; message: string }[];
      };
      expect(body.errors).toEqual([
        { field: '', message: 'The request body is nested too deeply.', location: 'body' },
      ]);
    } finally {
      await app.stop();
    }
  });

  it.each(['text', 'file'])(
    'answers 400 for a deeply nested JSON form part sent as %s',
    async (as) => {
      const app = createApplication({ plugins: [RuntimePlugin(), ValidationPlugin()] });
      await app.start();
      app.router.post('/tree', {
        middleware: [validateBody(z.object({ tree: formJson(nodeSchema) }), { forms: true })],
        handler: (ctx) => ctx.response.json({ ok: true }),
      });
      const send = (levels: number): Promise<Response> => {
        const text = deepBodyText(levels);
        const body = new FormData();
        if (as === 'text') body.set('tree', text);
        else body.set('tree', new File([text], 'tree.json', { type: 'application/json' }));
        return app.fetch(new Request('http://localhost/tree', { method: 'POST', body }));
      };
      try {
        expect((await send(3)).status).toBe(200);
        const response = await send(5_000);
        expect(response.status).toBe(400);
        expect(((await response.json()) as { errors: unknown[] }).errors).toEqual([
          { field: '', message: 'The request body is nested too deeply.', location: 'body' },
        ]);
      } finally {
        await app.stop();
      }
    },
  );

  it('rethrows a RangeError of the application for a form without a deep JSON part', async () => {
    const app = createApplication({ plugins: [RuntimePlugin(), ValidationPlugin()] });
    await app.start();
    const refuse = {
      safeParse(): never {
        throw new RangeError('the application refused this shape');
      },
    };
    app.router.post('/tree', {
      middleware: [validateBody(refuse, { forms: true })],
      handler: () => ctxTextOk(),
    });
    try {
      const body = new URLSearchParams([
        ['tree', '{"a":1}'],
        ['name', 'not JSON'],
      ]);
      const request = new Request('http://localhost/tree', { method: 'POST', body });
      expect((await app.fetch(request)).status).toBe(500);
      // A JSON body on the same route holds values that are no form parts.
      const json = new Request('http://localhost/tree', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"count":1}',
      });
      expect((await app.fetch(json)).status).toBe(500);
    } finally {
      await app.stop();
    }
  });

  it('answers 200 at 100 levels', async () => {
    const app = await treeApp();
    try {
      const response = await post(app, deepBodyText(100));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ depth: true, value: true });
    } finally {
      await app.stop();
    }
  });

  it('rethrows a RangeError a shallow body provoked, so the fault stays a 500', async () => {
    // Control: an application's own rule that throws for a shallow body.
    const shallowThrowing = {
      safeParse(data: unknown) {
        if (typeof data === 'object' && data !== null) {
          throw new RangeError('the application refused this shape');
        }
        return { success: true as const, data };
      },
    };
    const app = createApplication({ plugins: [RuntimePlugin(), ValidationPlugin()] });
    await app.start();
    app.router.post('/tree', {
      middleware: [validateBody(shallowThrowing)],
      handler: () => ctxTextOk(),
    });
    try {
      const response = await post(app, deepBodyText(3));
      expect(response.status).toBe(500);
      const body = (await response.json()) as Record<string, unknown>;
      expect(JSON.stringify(body)).not.toContain('nested too deeply');
    } finally {
      await app.stop();
    }
  });
});

/** The middleware-level shape of the depth answer, without a kernel. */
describe('the depth measurement of the raw value', () => {
  it('answers the depth issue for a deeply nested raw body', async () => {
    const parse = JSON.parse as (text: string) => unknown;
    const deep = parse(deepBodyText(5_000));
    const { ctx, responseSnapshot } = createFakeContext({
      request: { body: deep },
    });
    const middleware = createValidationMiddleware(
      nodeSchema,
      'body',
      new ValidationService(defaultFormatter),
      defaultFormatter,
    );
    await middleware(ctx, () => Promise.resolve());
    const snap = responseSnapshot();
    expect(snap.status).toBe(400);
    const body = JSON.parse(snap.body ?? '') as {
      errors: readonly { field: string; message: string }[];
    };
    expect(body.errors).toEqual([
      { field: '', message: 'The request body is nested too deeply.', location: 'body' },
    ]);
  });

  it('rethrows for a shallow raw body and a throwing schema', async () => {
    const { ctx } = createFakeContext({ request: { body: { name: 'n' } } });
    const middleware = createValidationMiddleware(
      {
        safeParse() {
          throw new RangeError('shallow refusal');
        },
      },
      'body',
      new ValidationService(defaultFormatter),
      defaultFormatter,
    );
    await expect(middleware(ctx, () => Promise.resolve())).rejects.toThrow('shallow refusal');
  });

  it('does not walk the bytes of a file when it measures the depth', async () => {
    const data = Object.defineProperty(new Uint8Array(4), 'read', {
      enumerable: true,
      get: () => {
        throw new Error('the bytes were walked');
      },
    });
    const { ctx } = createFakeContext({ request: { body: { data } } });
    const refuse = {
      safeParse(): never {
        throw new RangeError('shallow refusal');
      },
    };
    const service = new ValidationService(defaultFormatter);
    const middleware = createValidationMiddleware(refuse, 'body', service, defaultFormatter);
    await expect(middleware(ctx, () => Promise.resolve())).rejects.toThrow('shallow refusal');
  });
});

/** A handler that answers a small text body. */
function ctxTextOk(): { __handlerResult: true } {
  return { __handlerResult: true };
}
