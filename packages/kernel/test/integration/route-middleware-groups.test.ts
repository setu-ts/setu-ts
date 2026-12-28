import { describe, expect, it, vi } from 'vitest';
import type { MiddlewareFunction, RouteDefinition } from '@setu-ts/common';
import { createApplication } from '../../src/index.ts';
import { runtimePlugin } from '../fixtures/runtime-plugin.ts';
import { DiagnosticsCollector } from '../../src/diagnostics/collector.ts';

describe('route middleware groups', () => {
  async function exercise(definition: RouteDefinition, diagnostics = false) {
    const errors: unknown[] = [];
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'error-observer',
          version: '1.0.0',
          register(ctx) {
            ctx.lifecycle.onError((error) => {
              errors.push(error);
            });
          },
        },
      ],
      ...(diagnostics ? { diagnostics: {} } : {}),
    });
    app.router.post('/page', definition);
    await app.start();
    try {
      const response = await app.inject({ method: 'POST', url: '/page' });
      return {
        errors,
        response,
        snapshot: app.diagnostics?.snapshot(),
        events: app.diagnostics?.read(0).events,
      };
    } finally {
      await app.stop();
    }
  }

  it('runs static, selection, groups in selection order, then handler and unwinds', async () => {
    const observed = vi.spyOn(DiagnosticsCollector.prototype, 'observeMiddlewareStage');
    const calls: string[] = [];
    const stage =
      (name: string): MiddlewareFunction =>
      async (_ctx, next) => {
        calls.push(name);
        await next();
        calls.push(`${name}:after`);
      };
    const { response, events, snapshot } = await exercise(
      {
        middleware: [stage('static')],
        middlewareGroups: {
          groups: { a: [stage('a')], b: [stage('b'), stage('c')] },
          select: () => {
            calls.push('select');
            return ['b', 'a'];
          },
        },
        handler: (ctx) => {
          calls.push('handler');
          return ctx.response.status(201).text('rendered');
        },
      },
      true,
    );
    expect(response.statusCode).toBe(201);
    expect(calls).toEqual([
      'static',
      'select',
      'b',
      'c',
      'a',
      'handler',
      'a:after',
      'c:after',
      'b:after',
      'static:after',
    ]);
    const stages = events!.filter(
      (event) => event.kind === 'middleware' && event.stage === 'route',
    );
    expect(stages).toHaveLength(4);
    expect(
      observed.mock.calls
        .filter(([stage]) => stage.scope === 'route')
        .map(([stage]) => stage.position),
    ).toEqual([3, 2, 1, 0]);
    observed.mockRestore();
    expect(JSON.stringify(snapshot)).toContain('route');
  });

  it.each([{ selection: [] }, { selection: ['empty'] }])(
    'bypasses an empty selection $selection',
    async ({ selection }) => {
      const { response } = await exercise({
        middlewareGroups: { groups: { empty: [] }, select: () => selection },
        handler: (ctx) => ctx.response.text('handler'),
      });
      expect(response.body).toBe('handler');
    },
  );

  it('a responding group stops later groups and the handler', async () => {
    const calls: string[] = [];
    const { response } = await exercise({
      middlewareGroups: {
        groups: {
          refuse: [
            (ctx) => {
              calls.push('refuse');
              return ctx.response.status(429).text('blocked');
            },
          ],
          later: [
            (_ctx, next) => {
              calls.push('later');
              return next();
            },
          ],
        },
        select: () => ['refuse', 'later'],
      },
      handler: (ctx) => {
        calls.push('handler');
        return ctx.response.text('overwritten');
      },
    });
    expect(response.statusCode).toBe(429);
    expect(response.body).toBe('blocked');
    expect(calls).toEqual(['refuse']);
  });

  it.each(['missing', 'constructor', 'toString', '__proto__'])(
    'refuses undeclared %s before any group executes',
    async (key) => {
      const calls: string[] = [];
      const { response, errors } = await exercise({
        middlewareGroups: {
          groups: {
            good: [
              (_ctx, next) => {
                calls.push('group');
                return next();
              },
            ],
          },
          select: () => ['good', key],
        },
        handler: (ctx) => {
          calls.push('handler');
          return ctx.response.text('unsafe');
        },
      });
      expect(response.statusCode).toBe(500);
      expect(errors).toHaveLength(1);
      expect((errors[0] as Error).message).toBe(`route middleware group '${key}' is not declared`);
      expect(calls).toEqual([]);
    },
  );

  it.each(['throw', 'reject'])(
    'select %s uses the error path without invoking the handler',
    async (mode) => {
      let rendered = false;
      const { response } = await exercise({
        middlewareGroups: {
          groups: {},
          select: () => {
            if (mode === 'throw') throw new Error('selection failed');
            return Promise.reject(new Error('selection failed'));
          },
        },
        handler: (ctx) => {
          rendered = true;
          return ctx.response.text('unsafe');
        },
      });
      expect(response.statusCode).toBe(500);
      expect(rendered).toBe(false);
    },
  );

  it.each([false, true])(
    'static refusal prevents selection, even with next()=%s',
    async (callNext) => {
      let selected = false;
      let rendered = false;
      const { response } = await exercise({
        middleware: [
          (ctx, next) => {
            ctx.response.status(403).text('static');
            return callNext ? next() : undefined;
          },
        ],
        middlewareGroups: {
          groups: {},
          select: () => {
            selected = true;
            return [];
          },
        },
        handler: (ctx) => {
          rendered = true;
          return ctx.response.text('unsafe');
        },
      });
      expect(response.statusCode).toBe(403);
      expect(selected).toBe(false);
      expect(rendered).toBe(false);
    },
  );

  it('a selector ending the response keeps the empty-chain ended defense', async () => {
    let rendered = false;
    const { response } = await exercise({
      middlewareGroups: {
        groups: {},
        select: (ctx) => {
          ctx.response.status(403).text('selected');
          return [];
        },
      },
      handler: (ctx) => {
        rendered = true;
        return ctx.response.text('unsafe');
      },
    });
    expect(response.statusCode).toBe(403);
    expect(rendered).toBe(false);
  });
});

describe('the stages of a registered route', () => {
  const guard: MiddlewareFunction = (ctx) => {
    ctx.response.status(403).json({});
    return Promise.resolve();
  };

  async function statusAfter(definition: RouteDefinition, change: () => void): Promise<number> {
    const app = createApplication({ plugins: [runtimePlugin()] });
    app.router.get('/page', definition);
    await app.start();
    try {
      change();
      return (await app.inject({ method: 'GET', url: '/page' })).statusCode;
    } finally {
      await app.stop();
    }
  }

  it('are the ones it was registered with, whatever happens to the lists', async () => {
    const middleware = [guard];
    expect(
      await statusAfter({ middleware, handler: (ctx) => ctx.response.json({}) }, () => {
        middleware.length = 0;
      }),
    ).toBe(403);
    const groups = { admin: [guard] };
    expect(
      await statusAfter(
        {
          middlewareGroups: { groups, select: () => ['admin'] },
          handler: (ctx) => ctx.response.json({}),
        },
        () => {
          groups.admin = [];
        },
      ),
    ).toBe(403);
  });

  it('are the ones the route list shows', () => {
    const app = createApplication({ plugins: [runtimePlugin()] });
    const middleware: MiddlewareFunction[] = [];
    const groups: Record<string, MiddlewareFunction[]> = { admin: [] };
    class Page {
      readonly middleware = middleware;
      readonly middlewareGroups = { groups, select: () => ['admin'] };
      get name(): string {
        return 'page';
      }
      get schema(): { summary: string } {
        return { summary: 'Page' };
      }
      handler(): undefined {
        return undefined;
      }
    }
    app.router.get('/page', new Page() as unknown as RouteDefinition);
    middleware.push(guard);
    groups.admin?.push(guard);
    const listed = app.router.listRoutes()[0]?.definition;
    expect(listed?.middleware).toBeUndefined();
    expect(listed?.middlewareGroups?.groups.admin).toEqual([]);
    expect(listed).toMatchObject({ name: 'page', schema: { summary: 'Page' } });
    expect(listed?.handler).toBe(Page.prototype.handler);
  });

  it('are the ones the route list shows when a member is added or removed later', () => {
    const app = createApplication({ plugins: [runtimePlugin()] });
    const handler = () => undefined;
    const added = { handler } as unknown as Record<string, unknown>;
    const removed = { handler, middleware: [guard] } as unknown as Record<string, unknown>;
    app.router.get('/added', added as unknown as RouteDefinition);
    app.router.get('/removed', removed as unknown as RouteDefinition);
    added.middleware = [guard];
    added.middlewareGroups = { groups: { admin: [guard] }, select: () => ['admin'] };
    delete removed.middleware;
    const [first, second] = app.router.listRoutes();
    expect(first?.definition).toEqual({ handler });
    expect(second?.definition.middleware).toEqual([guard]);
  });

  it('cannot be changed through the route list', () => {
    const app = createApplication({ plugins: [runtimePlugin()] });
    app.router.get('/page', {
      middlewareGroups: { groups: { admin: [guard] }, select: () => ['admin'] },
      handler: (ctx) => ctx.response.json({}),
    });
    const listed = app.router.listRoutes()[0]?.definition.middlewareGroups;
    expect(Object.isFrozen(listed)).toBe(true);
    expect(Object.isFrozen(listed?.groups)).toBe(true);
    expect(Object.isFrozen(listed?.groups.admin)).toBe(true);
  });

  it('are read once from the definition', async () => {
    let reads = 0;
    const definition = {
      get middleware() {
        reads++;
        return [guard];
      },
      handler: () => undefined,
    } as unknown as RouteDefinition;
    expect(await statusAfter(definition, () => (reads = 0))).toBe(403);
    expect(reads).toBe(0);
  });

  it('call select on the object that declares it', async () => {
    const middlewareGroups = {
      chosen: 'admin',
      groups: { admin: [guard] },
      select() {
        return [this.chosen];
      },
    };
    expect(
      await statusAfter(
        { middlewareGroups, handler: (ctx) => ctx.response.json({}) },
        () => undefined,
      ),
    ).toBe(403);
  });
});
