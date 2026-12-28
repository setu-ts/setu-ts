/**
 * The kernel's option rules at the application's real surface: `inject()` on a
 * kernel application, or the public service with a recording fake. Every rule
 * has a control that shows the accepted shape still works as before.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES, RouteRegistrationError } from '@setu-ts/common';
import type {
  EnvVarSpec,
  HandlerResult,
  IPlugin,
  IPluginContext,
  IRequestContext,
  MiddlewareFunction,
  MiddlewareOptions,
  RouteDefinition,
  RouteMiddlewareGroups,
} from '@setu-ts/common';

import { createApplication } from '../../src/index.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { recordingLogger, withMessage } from '../fixtures/recording-logger.ts';
import type { LogCall } from '../fixtures/recording-logger.ts';
import { runtimePlugin } from '../fixtures/runtime-plugin.ts';

const ok = (ctx: IRequestContext): HandlerResult => ctx.response.text('ok');

/** A middleware that records one pass. */
function recorder(
  runs: string[],
): (ctx: IRequestContext, next: () => Promise<void>) => Promise<void> {
  return async (_ctx, next) => {
    runs.push('ran');
    await next();
  };
}

/** An application with the fake runtime, built around the given extra plugins. */
function appWith(plugins: IPlugin[] = []): ReturnType<typeof createApplication> {
  return createApplication({ plugins: [runtimePlugin({}), ...plugins] });
}

/** An application whose one plugin declares `spec` for `VAR` while it registers. */
function declaring(spec: unknown, env: Record<string, string> = { VAR: 'set' }) {
  return createApplication({
    plugins: [
      runtimePlugin(env),
      {
        name: 'env-declarer',
        version: '1.0.0',
        register(ctx: IPluginContext) {
          ctx.environment.validate({ VAR: spec as EnvVarSpec });
        },
      },
    ],
  });
}

/** A plugin registering the fake runtime and its HTTP adapter; counts its registration. */
function listeningPlugin(): IPlugin & {
  readonly registered: () => number;
  readonly bound: () => number;
} {
  const fake = createFakeRuntime();
  let registrations = 0;
  return {
    name: 'fake-runtime',
    version: '1.0.0',
    provides: [CAPABILITIES.RUNTIME, CAPABILITIES.HTTP_ADAPTER],
    register(ctx) {
      registrations++;
      ctx.services.register(CAPABILITIES.RUNTIME, fake.runtime);
      ctx.services.register(CAPABILITIES.HTTP_ADAPTER, fake.adapter);
    },
    registered: () => registrations,
    bound: () => fake.adapter.port,
  };
}

describe('route middleware', () => {
  it('refuses a present `middleware` member that is not a list of functions, when the route is registered', async () => {
    const app = appWith();
    for (const middleware of [undefined, null, 'guard', [null], [() => undefined, 'x'], {}]) {
      const register = (): void =>
        app.router.get('/x', { handler: ok, middleware } as unknown as RouteDefinition);
      expect(register).toThrow(RouteRegistrationError);
      expect(register).toThrow(/kernel: 'middleware(\[\d+\])?' must be/);
    }
    expect(app.router.listRoutes()).toEqual([]);

    // Control: an absent member, an empty list and a list of functions register.
    const runs: string[] = [];
    app.router.get('/absent', ok);
    app.router.get('/empty', { handler: ok, middleware: [] });
    app.router.get('/guarded', { handler: ok, middleware: [recorder(runs)] });
    await app.start();
    try {
      expect((await app.inject({ method: 'GET', url: '/absent' })).statusCode).toBe(200);
      expect((await app.inject({ method: 'GET', url: '/empty' })).statusCode).toBe(200);
      expect((await app.inject({ method: 'GET', url: '/guarded' })).body).toBe('ok');
      expect(runs).toEqual(['ran']);
    } finally {
      await app.stop();
    }
  });

  it("refuses the same member inside a group and through a plugin's `ctx.router`", async () => {
    const app = appWith();
    const inGroup = (): void =>
      app.router.group('/api', (group) => {
        group.get('/x', { handler: ok, middleware: null } as unknown as RouteDefinition);
      });
    expect(inGroup).toThrow(RouteRegistrationError);
    expect(inGroup).toThrow(/'middleware' must be a list of functions/);
    expect(app.router.listRoutes()).toEqual([]);

    const bad = appWith([
      {
        name: 'bad-routes',
        version: '1.0.0',
        register(ctx: IPluginContext) {
          ctx.router.get('/from-plugin', {
            handler: ok,
            middleware: 'guard',
          } as unknown as RouteDefinition);
        },
      },
    ]);
    const failure = await bad.start().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(RouteRegistrationError);
    expect((failure as Error).message).toContain("'middleware' must be a list of functions");

    // Control: a group and a plugin each register a guarded route that runs it.
    const runs: string[] = [];
    const runsToo: string[] = [];
    const good = appWith([
      {
        name: 'good-routes',
        version: '1.0.0',
        register(ctx: IPluginContext) {
          ctx.router.get('/from-plugin', { handler: ok, middleware: [recorder(runsToo)] });
        },
      },
    ]);
    good.router.group('/api', (group) => {
      group.get('/x', { handler: ok, middleware: [recorder(runs)] });
    });
    await good.start();
    try {
      expect((await good.inject({ method: 'GET', url: '/api/x' })).statusCode).toBe(200);
      expect((await good.inject({ method: 'GET', url: '/from-plugin' })).statusCode).toBe(200);
      expect(runs).toEqual(['ran']);
      expect(runsToo).toEqual(['ran']);
    } finally {
      await good.stop();
    }
  });

  it('calls a handler declared as a method on the definition that declares it', async () => {
    const app = appWith();
    const definition = {
      tag: 'from-definition',
      handler(ctx: IRequestContext): HandlerResult {
        return ctx.response.text(this.tag);
      },
    };
    app.router.get('/self', definition);
    // Control: a plain function handler answers as before.
    app.router.get('/plain', ok);
    await app.start();
    try {
      expect((await app.inject({ method: 'GET', url: '/self' })).body).toBe('from-definition');
      expect((await app.inject({ method: 'GET', url: '/plain' })).body).toBe('ok');
    } finally {
      await app.stop();
    }
  });

  it('calls a `middlewareGroups.select` declared as a method on the groups that declare it', async () => {
    const app = appWith();
    const runs: string[] = [];
    const groups = {
      chosen: ['audit'],
      groups: { audit: [recorder(runs)] },
      select(): readonly string[] {
        return this.chosen;
      },
    };
    app.router.get('/self', { handler: ok, middlewareGroups: groups });
    // Control: a function-literal selector answers as before.
    app.router.get('/literal', {
      handler: ok,
      middlewareGroups: { groups: { audit: [recorder(runs)] }, select: () => ['audit'] },
    });
    await app.start();
    try {
      expect((await app.inject({ method: 'GET', url: '/self' })).statusCode).toBe(200);
      expect((await app.inject({ method: 'GET', url: '/literal' })).statusCode).toBe(200);
      expect(runs).toEqual(['ran', 'ran']);
    } finally {
      await app.stop();
    }
  });
});

describe('priorities', () => {
  it('refuses in `middleware.add` a priority that is not a finite number, ordering any other as given', async () => {
    const app = appWith();
    for (const priority of [NaN, Infinity, -Infinity, '10', null, true]) {
      const add = (): void =>
        app.middleware.add((_ctx, next) => next(), {
          priority,
        } as unknown as MiddlewareOptions);
      expect(add).toThrow(/kernel: 'priority' must be a number/);
    }
    expect(() => app.middleware.add(null as unknown as MiddlewareFunction, {})).toThrow(
      /'middleware'/,
    );
    expect(() => app.middleware.add((_ctx, next) => next(), { name: '' })).toThrow(/'name'/);

    // Control: a negative fraction and zero order the stages as given.
    const order: string[] = [];
    app.middleware.add(
      async (_ctx, next) => {
        order.push('first');
        await next();
      },
      { priority: -0.5, name: 'first' },
    );
    app.middleware.add(
      async (_ctx, next) => {
        order.push('second');
        await next();
      },
      { priority: 0 },
    );
    app.router.get('/order', (ctx) => ctx.response.json(order));
    await app.start();
    try {
      expect((await app.inject({ method: 'GET', url: '/order' })).json()).toEqual([
        'first',
        'second',
      ]);
    } finally {
      await app.stop();
    }
  });

  it('refuses at register() a plugin priority that is not a finite number, keeping the plugin out', async () => {
    const app = appWith();
    const plugin = (priority: number): IPlugin => ({
      name: 'p',
      version: '1.0.0',
      priority,
      register() {},
    });
    for (const priority of [NaN, Infinity, '1', null]) {
      expect(() => app.register(plugin(priority as unknown as number))).toThrow(/'priority'/);
    }
    expect(app.hasPlugin('p')).toBe(false);

    // Control: a negative fraction and a positive fraction order the plugins.
    const seen: string[] = [];
    app.register({
      name: 'late',
      version: '1.0.0',
      priority: 10.5,
      register: () => void seen.push('late'),
    });
    app.register({
      name: 'early',
      version: '1.0.0',
      priority: -3.5,
      register: () => void seen.push('early'),
    });
    await app.start();
    await app.stop();
    expect(seen).toEqual(['early', 'late']);
  });
});

describe('environment.validate', () => {
  it('refuses a `type` that is not one of the three words, and a `required` that is not a boolean', async () => {
    await expect(declaring({ type: 'strng' }).start()).rejects.toThrow(
      "kernel: 'VAR.type' must be one of 'string', 'number', 'boolean'; received a string.",
    );
    await expect(declaring({ required: 'yes' }).start()).rejects.toThrow(
      "kernel: 'VAR.required' must be a boolean",
    );
    await expect(declaring({ default: {} }).start()).rejects.toThrow(
      "kernel: 'VAR.default' must be a string, a number or a boolean; received an object.",
    );

    // Control: the three words, a boolean and an empty-text default start.
    const app = declaring({ type: 'string', required: true, default: '' });
    await app.start();
    await app.stop();
  });

  it('counts a required variable that is blank as missing in every way', async () => {
    // Without a default it is the missing violation.
    await expect(
      declaring({ required: true, type: 'number' }, { VAR: '   ' }).start(),
    ).rejects.toThrow("Required environment variable 'VAR' is missing");
    await expect(declaring({ required: true }, { VAR: '' }).start()).rejects.toThrow(
      "Required environment variable 'VAR' is missing",
    );

    // With a default the default applies.
    const fake = createFakeRuntime({ env: { VAR: '' } });
    const defaulted = createApplication({
      plugins: [
        {
          name: 'fake-runtime',
          version: '1.0.0',
          provides: [CAPABILITIES.RUNTIME],
          register: (ctx) => void ctx.services.register(CAPABILITIES.RUNTIME, fake.runtime),
        },
        {
          name: 'env-declarer',
          version: '1.0.0',
          register(ctx: IPluginContext) {
            ctx.environment.validate({ VAR: { required: true, default: '3000', type: 'number' } });
          },
        },
      ],
    });
    await defaulted.start();
    await defaulted.stop();
    expect(fake.runtime.env['VAR']).toBe('3000');

    // Control: a set value starts; a variable nobody requires stays as it was.
    const set = declaring({ required: true, type: 'number' }, { VAR: '8080' });
    await set.start();
    await set.stop();
    await expect(declaring({ type: 'number' }, { VAR: '' }).start()).rejects.toThrow(
      "Environment variable 'VAR' expected a number",
    );
  });
});

describe('route paths', () => {
  it('refuses an empty path outside a group, while a group answers for its own prefix', async () => {
    const app = appWith();
    for (const path of ['', null, '  ', 42]) {
      const register = (): void => app.router.get(path as unknown as string, ok);
      expect(register).toThrow(RouteRegistrationError);
      expect(register).toThrow(/'path'/);
    }
    expect(app.router.listRoutes()).toEqual([]);

    // Control: `/` registers; `group('')` and `group('/')` answer for the paths
    // written inside them, and a group answers for its own prefix.
    app.router.get('/', ok);
    app.router.group('', (group) => group.get('/plain', ok));
    app.router.group('/', (group) => group.get('/slash', ok));
    app.router.group('/api', (group) => group.get('', ok));
    app.router.group('', (group) => group.post('', ok));
    for (const prefix of [null, undefined, 5, ' ']) {
      const nested = () =>
        app.router.group('/outer', (group) => group.group(prefix as string, () => {}));
      for (const refused of [() => app.router.group(prefix as string, () => {}), nested]) {
        expect(refused).toThrow("'prefix'");
      }
    }
    await app.start();
    try {
      for (const url of ['/', '/plain', '/slash', '/api']) {
        expect((await app.inject({ method: 'GET', url })).statusCode, url).toBe(200);
      }
      expect((await app.inject({ method: 'POST', url: '/' })).statusCode).toBe(200);
      const posts = app.router.listRoutes().filter(({ method }) => method === 'POST');
      expect(posts.map(({ path }) => path)).toEqual(['/']);
    } finally {
      await app.stop();
    }
  });
});

describe('diagnostics', () => {
  it('reads each label family as a list of text', () => {
    expect(() =>
      createApplication({ diagnostics: { labels: { routes: '/users' as never } } }),
    ).toThrow(
      "kernel: 'diagnostics.labels.routes' must be a list of strings with clean edges; received a string.",
    );
    expect(() =>
      createApplication({ diagnostics: { labels: { plugins: [null] as never } } }),
    ).toThrow(/'diagnostics\.labels\.plugins\[0\]' must be a non-empty string/);

    // Control: lists of text enable diagnostics.
    const app = createApplication({ diagnostics: { labels: { routes: ['/users'] } } });
    expect(app.diagnostics).toBeDefined();
  });
});

describe('middleware groups selector', () => {
  it('answers 500 unless `select` answers a list, for that request only', async () => {
    const calls: LogCall[] = [];
    const app = appWith([recordingLogger(calls)]);
    const runs: string[] = [];
    // A set is iterable but not a list; it is refused like every other answer.
    const selectors = [
      ['/text', (): unknown => 'audit'],
      ['/nothing', (): Promise<undefined> => Promise.resolve(undefined)],
      ['/array-like', (): unknown => ({ 0: 'audit', length: 1 })],
      ['/set', (): unknown => new Set(['audit'])],
    ] as const;
    for (const [path, select] of selectors) {
      app.router.get(path, {
        handler: ok,
        middlewareGroups: {
          groups: { audit: [recorder(runs)] },
          select: select as unknown as RouteMiddlewareGroups['select'],
        },
      });
    }
    // Control: a list, an empty list and a promised list each answer.
    app.router.get('/list', {
      handler: ok,
      middlewareGroups: { groups: { audit: [recorder(runs)] }, select: () => ['audit'] },
    });
    app.router.get('/empty', {
      handler: ok,
      middlewareGroups: { groups: { audit: [recorder(runs)] }, select: () => Promise.resolve([]) },
    });
    await app.start();
    try {
      for (const [path] of selectors) {
        const response = await app.inject({ method: 'GET', url: path });
        expect(response.statusCode, path).toBe(500);
        expect(response.body).not.toContain('must be a list');
      }
      const causes = withMessage(calls, 'Unhandled request error').map(
        (call) => call.metadata?.['message'],
      );
      expect(causes).toHaveLength(selectors.length);
      for (const cause of causes) {
        expect(String(cause)).toContain("kernel: 'middlewareGroups.select' must be a list");
      }
      expect((await app.inject({ method: 'GET', url: '/list' })).statusCode).toBe(200);
      expect((await app.inject({ method: 'GET', url: '/empty' })).statusCode).toBe(200);
      expect(runs).toEqual(['ran']);
    } finally {
      await app.stop();
    }
  });
});

describe('service registry', () => {
  it('gives `override` and `multi` their effect only when exactly true, refusing any other defined value that is not a boolean', () => {
    const registry = createApplication().services;
    registry.register('cap', { n: 1 });
    for (const value of ['true', 1, null, {}]) {
      const register = (): void => registry.register('cap', { n: 2 }, { override: value } as never);
      expect(register).toThrow(TypeError);
      expect(register).toThrow("kernel: 'override' must be a boolean");
    }
    expect(() => registry.register('cap', { n: 2 }, { multi: 'true' } as never)).toThrow(
      "'multi' must be a boolean",
    );
    expect(registry.get<{ readonly n: number }>('cap').n).toBe(1);
    expect(registry.getAll('cap')).toHaveLength(1);
    expect(() => registry.registerFactory('lazy', null as unknown as () => object)).toThrow(
      "'factory' must be a function",
    );

    // Control: `false` has no effect, `true` replaces, and `multi: true` adds.
    expect(() => registry.register('cap', { n: 3 }, { override: false })).toThrow(
      /already registered/,
    );
    registry.register('cap', { n: 4 }, { override: true });
    expect(registry.get<{ readonly n: number }>('cap').n).toBe(4);
    expect(() => registry.register('cap', { n: 5 })).toThrow(/already registered/);
    registry.register('single', {}, { multi: false });
    expect(() => registry.register('single', {}, { multi: false })).toThrow(/already registered/);
    registry.register('many', { n: 1 }, { multi: true });
    registry.register('many', { n: 2 }, { multi: true });
    expect(registry.getAll<{ readonly n: number }>('many').map((entry) => entry.n)).toEqual([1, 2]);
  });
});

describe('createApplication and start', () => {
  it('refuses `plugins` that is present but not a list', () => {
    for (const plugins of [null, 'runtime', 42, {}]) {
      expect(() => createApplication({ plugins: plugins as unknown as IPlugin[] })).toThrow(
        /kernel: 'plugins' must be a list of plugins/,
      );
    }
    // Control: a list, empty or not, is accepted.
    expect(createApplication({ plugins: [] }).hasPlugin('fake-runtime')).toBe(false);
    expect(createApplication({ plugins: [runtimePlugin({})] }).hasPlugin('fake-runtime')).toBe(
      true,
    );
  });

  it('refuses a port that is not a whole number from 0 to 65535 before any plugin runs', async () => {
    const plugin = listeningPlugin();
    const app = createApplication({ plugins: [plugin] });
    for (const port of [65_536, -1, 1.5, '80', NaN, null]) {
      await expect(app.start({ port } as unknown as { port: number })).rejects.toThrow(/'port'/);
    }
    await expect(app.start({ hostname: '' })).rejects.toThrow(/'hostname'/);
    expect(plugin.registered()).toBe(0);

    // Control: a retry with a port in range starts and listens on it.
    await app.start({ port: 0, hostname: '127.0.0.1' });
    expect(plugin.registered()).toBe(1);
    expect(plugin.bound()).toBe(0);
    await app.stop();
  });
});
