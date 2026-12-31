import { describe, expect, it, vi } from 'vitest';

import { AuthPlugin } from '@setu-ts/auth-plugin';
import { EventsPlugin } from '@setu-ts/events-plugin';
import { CAPABILITIES, createToken } from '@setu-ts/common';
import type { IContainer, IPlugin, IRequestContext } from '@setu-ts/common';
import { Buffer } from 'node:buffer';
import { DiPlugin } from '@setu-ts/di-plugin';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { ViewPlugin } from '@setu-ts/view-plugin';

import {
  Ability,
  Controller,
  Ctx,
  DecoratorPlugin,
  Get,
  Inject,
  Injectable,
  Module,
  OnEvent,
  Policy,
  Optional,
  Params,
  Render,
} from '../../src/index.ts';
import type { DecoratorPluginOptions } from '../../src/index.ts';

function appWith(options: DecoratorPluginOptions, ...plugins: IPlugin[]) {
  return createApplication({ plugins: [RuntimePlugin(), ...plugins, DecoratorPlugin(options)] });
}

describe('decorated class registration', () => {
  it.each([false, true])(
    'refuses two classes for one token before construction (DI: %s)',
    async (di) => {
      const constructed = vi.fn();
      @Injectable({ token: 'shared' })
      class First {
        constructor() {
          constructed();
        }
      }
      @Injectable({ token: 'shared' })
      class Second {}

      @Module({ providers: [First] })
      class Feature {}

      const app = appWith({ modules: [Feature], services: [Second] }, ...(di ? [DiPlugin()] : []));
      try {
        await expect(app.start()).rejects.toThrow(/First.*Second.*shared.*class name.*@Injectable/);
        expect(constructed).not.toHaveBeenCalled();
      } finally {
        await app.stop();
      }
    },
  );

  it.each([false, true])(
    'uses identical controller names only as DI tokens (DI: %s)',
    async (di) => {
      @Controller('/first')
      class Same {
        @Get('/')
        get(): string {
          return 'first';
        }
      }
      const Other = (() => {
        @Controller('/second')
        class Same {
          @Get('/')
          get(): string {
            return 'second';
          }
        }
        return Same;
      })();
      const app = appWith({ controllers: [Same, Same, Other] }, ...(di ? [DiPlugin()] : []));
      try {
        if (di) {
          await expect(app.start()).rejects.toThrow(/Same.*Same.*'Same'/);
        } else {
          await app.start();
          expect((await app.inject({ method: 'GET', url: '/first' })).json()).toBe('first');
          expect((await app.inject({ method: 'GET', url: '/second' })).json()).toBe('second');
        }
      } finally {
        await app.stop();
      }
    },
  );

  it.each([
    ['controllers', false],
    ['controllers', true],
    ['ingress', false],
    ['ingress', true],
  ] as const)('refuses a service and one of %s with the same name (DI: %s)', async (list, di) => {
    const Service = (() => {
      @Injectable()
      class Orders {}
      return Orders;
    })();
    @Controller('/orders')
    class Orders {
      @Get('/')
      get(): string {
        return 'orders';
      }
      @OnEvent('orders.placed')
      placed(): void {}
    }
    const app = appWith(
      { services: [Service], [list]: [Orders] },
      EventsPlugin(),
      ...(di ? [DiPlugin()] : []),
    );
    try {
      await expect(app.start()).rejects.toThrow(/Orders and Orders are both listed.*'Orders'/);
    } finally {
      await app.stop();
    }
  });

  it.each([false, true])(
    'runs ingress classes of one name unless the container registers them (DI: %s)',
    async (di) => {
      const ran: string[] = [];
      const make = (label: string) => {
        class Jobs {
          @OnEvent('jobs.requested')
          run(): void {
            ran.push(label);
          }
        }
        return Jobs;
      };
      const app = appWith(
        { ingress: [make('first'), make('second')] },
        EventsPlugin(),
        ...(di ? [DiPlugin()] : []),
      );
      try {
        if (di) {
          await expect(app.start()).rejects.toThrow(/Jobs and Jobs are both listed/);
        } else {
          await app.start();
          await app.services
            .get(CAPABILITIES.EVENTS)
            .publish({ id: '1', type: 'jobs.requested', occurredOn: new Date(0), data: undefined });
          expect(ran).toEqual(['first', 'second']);
        }
      } finally {
        await app.stop();
      }
    },
  );

  it('refuses scoped services before a later DI plugin registers', async () => {
    @Injectable({ scope: 'scoped' })
    class Scoped {}
    const app = appWith(
      { services: [Scoped] },
      {
        ...DiPlugin(),
        dependencies: ['decorator-plugin'],
      },
    );
    try {
      await expect(app.start()).rejects.toThrow(
        /Scoped.*scoped.*register DiPlugin before DecoratorPlugin.*remove the scope/,
      );
    } finally {
      await app.stop();
    }
  });

  it('refuses a scoped module factory before invoking it', async () => {
    const factory = vi.fn(() => ({}));
    @Module({ providers: [{ provide: 'scoped-factory', useFactory: factory, scope: 'scoped' }] })
    class Feature {}
    const app = appWith({ modules: [Feature] });
    try {
      await expect(app.start()).rejects.toThrow(/scoped-factory.*scoped.*remove the scope/);
      expect(factory).not.toHaveBeenCalled();
    } finally {
      await app.stop();
    }
  });

  it.each([false, true])(
    'counts required constructor arguments on services and controllers (DI: %s)',
    async (di) => {
      @Controller('/incomplete')
      @Inject('first')
      class Incomplete {
        constructor(
          readonly first: unknown,
          readonly second: unknown,
        ) {}
        @Get('/')
        get(): string {
          return 'incomplete';
        }
      }
      for (const options of [{ services: [Incomplete] }, { controllers: [Incomplete] }]) {
        const app = appWith(options, ...(di ? [DiPlugin()] : []));
        try {
          await expect(app.start()).rejects.toThrow(/Incomplete.*2 required.*names 1/);
        } finally {
          await app.stop();
        }
      }
    },
  );

  it.each([false, true])(
    'checks an inherited @Inject list against the constructor it belongs to (DI: %s)',
    async (di) => {
      @Inject('first')
      class Base {
        constructor(
          readonly first: unknown,
          readonly second: unknown,
        ) {}
      }
      @Injectable({ token: 'short' })
      class Short extends Base {}
      @Injectable({ token: 'own' })
      @Inject()
      class Own extends Base {
        constructor() {
          super(1, 2);
        }
      }
      const refused = appWith({ services: [Short] }, ...(di ? [DiPlugin()] : []));
      try {
        await expect(refused.start()).rejects.toThrow(/Short has 2 required.*names 1/);
      } finally {
        await refused.stop();
      }
      const app = appWith({ services: [Own] }, ...(di ? [DiPlugin()] : []));
      try {
        await app.start();
        const own = di
          ? app.services.get<IContainer>(CAPABILITIES.DI_CONTAINER).resolve('own')
          : app.services.get('own');
        expect(own).toMatchObject({ first: 1, second: 2 });
      } finally {
        await app.stop();
      }
    },
  );

  it.each([false, true])(
    'checks constructor arguments on policies and ingress (DI: %s)',
    async (di) => {
      @Policy('access')
      class Access {
        constructor(readonly missing: unknown) {}
        @Ability()
        ok(): boolean {
          return true;
        }
      }
      class Ingress {
        constructor(readonly missing: unknown) {}
        @OnEvent('work.requested')
        run(): void {}
      }
      for (const [options, name] of [
        [{ policies: [Access] }, 'Access'],
        [{ ingress: [Ingress] }, 'Ingress'],
      ] as const) {
        const app = appWith(
          options,
          AuthPlugin({ jwt: { secret: 'test-secret-with-at-least-32-characters' }, policies: [] }),
          EventsPlugin(),
          ...(di ? [DiPlugin()] : []),
        );
        try {
          await expect(app.start()).rejects.toThrow(new RegExp(`${name}.*1 required.*no .@Inject`));
        } finally {
          await app.stop();
        }
      }
    },
  );

  it.each(['controller', 'ingress'] as const)('refuses a scoped %s without DI', async (kind) => {
    @Controller('/scoped')
    @Injectable({ scope: 'scoped' })
    class ScopedController {
      @Get('/')
      get(): string {
        return 'ok';
      }
    }
    @Injectable({ scope: 'scoped' })
    class ScopedIngress {
      @OnEvent('run')
      run(): void {}
    }
    const options =
      kind === 'controller' ? { controllers: [ScopedController] } : { ingress: [ScopedIngress] };
    const app = appWith(options, EventsPlugin());
    try {
      await expect(app.start()).rejects.toThrow(/Scoped\w+ has scope 'scoped'; register DiPlugin/);
    } finally {
      await app.stop();
    }
  });

  it('refuses a scoped policy without DI and checks its token against the services', async () => {
    @Policy('access')
    @Injectable({ token: 'access', scope: 'scoped' })
    class Access {
      @Ability()
      ok(): boolean {
        return true;
      }
    }
    @Injectable({ token: 'access' })
    class Other {}
    for (const [services, message] of [
      [[], /Access.*scoped.*remove the scope/],
      [[Other], /Other.*Access.*'access'/],
    ] as const) {
      const app = appWith(
        { policies: [Access], services },
        AuthPlugin({ jwt: { secret: 'test-secret-with-at-least-32-characters' }, policies: [] }),
      );
      try {
        await expect(app.start()).rejects.toThrow(message);
      } finally {
        await app.stop();
      }
    }
  });

  it('keeps one listed class behind a previously registered instance', async () => {
    const instance = {};
    const constructed = vi.fn();
    @Injectable({ token: 'external', scope: 'scoped' })
    @Inject()
    class Listed {
      constructor(_arg: unknown) {
        constructed();
      }
    }
    @Module({ providers: [{ provide: 'external', useFactory: () => instance }] })
    class Feature {}
    const app = appWith({ modules: [Feature], services: [Listed, Listed] });
    try {
      await app.start();
      expect(app.services.get('external')).toBe(instance);
      expect(constructed).not.toHaveBeenCalled();
    } finally {
      await app.stop();
    }
  });

  it.each([false, true])('explains a dependency on a later class (circular: %s)', async (cycle) => {
    @Injectable({ token: 'a' })
    @Inject('b')
    class A {
      constructor(readonly b: unknown) {}
    }
    @Injectable({ token: 'b' })
    @Inject(...(cycle ? ['a'] : []))
    class B {}
    const app = appWith({ services: [A, B] });
    try {
      await expect(app.start()).rejects.toThrow(
        cycle
          ? /A and B need each other: a → b → a.*Break the circle.*DiPlugin refuses/
          : /A needs 'b', which B provides, but B is listed after A.*List B first.*DiPlugin/,
      );
    } finally {
      await app.stop();
    }
  });

  it('names a typed token that requires DI, even when optional', async () => {
    const token = createToken<object>('typed-value');
    @Inject(Optional(token))
    class Consumer {
      constructor(readonly value: unknown) {}
    }
    const app = appWith({ services: [Consumer] });
    try {
      await expect(app.start()).rejects.toThrow(
        /Consumer.*typed-value.*typed token.*only a DI container resolves.*register DiPlugin/,
      );
    } finally {
      await app.stop();
    }
  });

  it('preserves inherited typed tokens and optional identity in DI', async () => {
    const token = createToken<string>('value');
    const absent = createToken<string>('value');
    class Base {
      constructor(
        readonly value: string,
        readonly missing = 'default',
      ) {}
    }
    @Inject(token, Optional(absent))
    class Parent extends Base {}
    @Controller('/typed')
    class Child extends Parent {
      @Get('/')
      get(): string {
        return this.value + ':' + this.missing;
      }
    }
    const app = appWith({ controllers: [Child] }, DiPlugin(), {
      name: 'typed-values',
      version: '1.0.0',
      dependencies: ['di-plugin'],
      register(ctx) {
        ctx.container?.register(token, { useValue: 'resolved' });
      },
    });
    try {
      await app.start();
      expect((await app.inject({ method: 'GET', url: '/typed' })).json()).toBe('resolved:default');
    } finally {
      await app.stop();
    }
  });

  it.each([false, true])(
    'warns once per class unless it is listed in ingress (ingress: %s)',
    async (ingress) => {
      const warn = vi.fn();
      const logger = {
        level: 'warn' as const,
        fatal: vi.fn(),
        error: vi.fn(),
        warn,
        info: vi.fn(),
        debug: vi.fn(),
        trace: vi.fn(),
        child: () => logger,
      };
      class Jobs {
        @OnEvent('jobs.requested')
        run(): void {}
      }
      @Policy('access')
      class Access {
        @OnEvent('access.changed')
        change(): void {}

        @Ability()
        ok(): boolean {
          return true;
        }
      }
      @Module({ providers: [Jobs] })
      class Feature {}
      const app = appWith(
        {
          services: [Jobs],
          modules: [Feature],
          policies: [Access],
          ingress: ingress ? [Jobs, Access] : [],
        },
        EventsPlugin(),
        AuthPlugin({ jwt: { secret: 'test-secret-with-at-least-32-characters' }, policies: [] }),
        {
          name: 'capturing-logger',
          version: '1.0.0',
          provides: [CAPABILITIES.LOGGER],
          register(ctx) {
            ctx.services.register(CAPABILITIES.LOGGER, logger);
          },
        },
      );
      try {
        await app.start();
        expect(
          warn.mock.calls.filter(([message]) =>
            String(message).includes('ingress decorators are ignored'),
          ),
        ).toEqual(
          ingress
            ? []
            : [
                [
                  expect.stringContaining('registered as a service'),
                  expect.objectContaining({ service: 'Jobs' }),
                ],
                [
                  expect.stringContaining('registered as a policy'),
                  expect.objectContaining({ policy: 'Access' }),
                ],
              ],
        );
      } finally {
        await app.stop();
      }
    },
  );
});

describe('decorated HTTP return values', () => {
  it.each([
    ['Response', () => new Response('ok')],
    [
      'Response',
      () => ({
        [Symbol.toStringTag]: 'Response',
        status: 200,
        headers: new Headers(),
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
        text: () => Promise.resolve('ok'),
      }),
    ],
    ['ArrayBuffer', () => new ArrayBuffer(1)],
    ['Uint8Array', () => new Uint8Array(1)],
    ['Buffer', () => Buffer.from('ok')],
    ['DataView', () => new DataView(new ArrayBuffer(1))],
    ['Blob', () => new Blob(['ok'])],
    ['ReadableStream', () => new ReadableStream()],
  ])('refuses a returned %s and logs the named error', async (kind, value) => {
    const error = vi.fn();
    const logger = {
      level: 'error' as const,
      fatal: vi.fn(),
      error,
      warn: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
      trace: vi.fn(),
      child: () => logger,
    };
    const view = vi.fn(() => 'rendered');
    @Controller('/results')
    class Results {
      @Get('/')
      get(): unknown {
        return value();
      }

      @Get('/render')
      @Render(view)
      render(): unknown {
        return value();
      }

      @Get('/send')
      @Params(Ctx())
      send(ctx: IRequestContext) {
        return ctx.response.send(new Uint8Array([65]));
      }

      @Get('/stream')
      @Params(Ctx())
      stream(ctx: IRequestContext) {
        return ctx.response.stream(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([66]));
              controller.close();
            },
          }),
        );
      }
    }
    const app = appWith({ controllers: [Results] }, ViewPlugin(), {
      name: 'capturing-logger',
      version: '1.0.0',
      provides: [CAPABILITIES.LOGGER],
      register(ctx) {
        ctx.services.register(CAPABILITIES.LOGGER, logger);
      },
    });
    try {
      await app.start();
      expect((await app.inject({ method: 'GET', url: '/results' })).statusCode).toBe(500);
      expect((await app.inject({ method: 'GET', url: '/results/render' })).statusCode).toBe(500);
      expect(view).not.toHaveBeenCalled();
      expect(JSON.stringify(error.mock.calls)).toContain('UnsupportedReturnValueError');
      expect(JSON.stringify(error.mock.calls)).toContain('Results.get');
      expect(JSON.stringify(error.mock.calls)).toContain(kind);
      expect(await (await app.fetch(new Request('http://local/results/send'))).text()).toBe('A');
      expect(await (await app.fetch(new Request('http://local/results/stream'))).text()).toBe('B');
    } finally {
      await app.stop();
    }
  });
});
