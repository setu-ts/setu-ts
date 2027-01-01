import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  IIngressBehavior,
  ILogger,
  IPipelineBehavior,
  MiddlewareFunction,
} from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { EventsPlugin } from '@setu-ts/events-plugin';
import { AuthPlugin, authMiddleware } from '@setu-ts/auth-plugin';
import { CqrsPlugin } from '@setu-ts/cqrs-plugin';
import { MessagingPlugin } from '@setu-ts/messaging-plugin';

import {
  Ability,
  ApiResponse,
  ApiTags,
  CommandHandler,
  Controller,
  DecoratorPlugin,
  Gateway,
  Get,
  GrpcMethod,
  HttpCode,
  Inject,
  Injectable,
  OnEvent,
  OnMessage,
  Optional,
  Permissions,
  Policy,
  Redirect,
  RequirePolicy,
  ResponseHeader,
  Roles,
  RouteName,
  Subscribe,
  UseFilters,
  UseGuards,
  UseIngressBehaviors,
  UseInterceptors,
  UseMiddleware,
  UsePipelineBehaviors,
} from '../../src/index.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';

describe('inherited decorators', () => {
  beforeEach(() => metadataStore.clear());

  const pipelineDecorators = [
    ['guards', UseGuards],
    ['middleware', UseMiddleware],
    [
      'after idempotency',
      (step: MiddlewareFunction) => UseMiddleware(step, { position: 'after-idempotency' }),
    ],
    ['interceptors', UseInterceptors],
    ['filters', UseFilters],
  ] as const;
  describe.each(pipelineDecorators)('class %s', (_name, decorate) => {
    it.each(['own path', 'inherited path', 'three classes'] as const)(
      'runs base first with %s',
      async (shape) => {
        const calls: string[] = [];
        function step(label: string): MiddlewareFunction {
          return (_ctx, next) => {
            calls.push(label);
            return next();
          };
        }

        @Controller('/base')
        @decorate(step('base'))
        class Base {
          @Get('/')
          read(): string {
            calls.push('handler');
            return 'base';
          }
        }

        @Controller('/own')
        @decorate(step('own'))
        class Own extends Base {
          override read(): string {
            calls.push('handler');
            return 'own';
          }
        }

        class Inherited extends Base {}

        @decorate(step('leaf'))
        class Leaf extends Own {}

        const target = shape === 'own path' ? Own : shape === 'inherited path' ? Inherited : Leaf;
        const app = createApplication({
          plugins: [RuntimePlugin(), DecoratorPlugin({ controllers: [target] })],
        });
        try {
          await app.start();
          const response = await app.inject({
            method: 'GET',
            url: shape === 'inherited path' ? '/base' : '/own',
          });
          expect(response.statusCode).toBe(200);
          expect(response.json()).toBe(shape === 'inherited path' ? 'base' : 'own');
          expect(calls).toEqual(
            shape === 'own path'
              ? ['base', 'own', 'handler']
              : shape === 'inherited path'
                ? ['base', 'handler']
                : ['base', 'own', 'leaf', 'handler'],
          );
        } finally {
          await app.stop();
        }
      },
    );
  });

  it('stops at a base guard before the subclass guard or handler', async () => {
    const calls: string[] = [];
    @Controller('/base')
    @UseGuards((ctx) => {
      calls.push('base');
      return ctx.response.status(403).json({ refused: true });
    })
    class Base {
      @Get('/')
      read(): string {
        calls.push('handler');
        return 'base';
      }
    }

    @Controller('/own')
    @UseGuards((_ctx, next) => {
      calls.push('own');
      return next();
    })
    class Own extends Base {}

    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ controllers: [Own] })],
    });
    try {
      await app.start();
      const response = await app.inject({ method: 'GET', url: '/own' });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({ refused: true });
      expect(calls).toEqual(['base']);
    } finally {
      await app.stop();
    }
  });

  it('replaces a bound route, keeps an undecorated override, and leaves the base routes intact', async () => {
    @Controller('/base')
    class Base {
      @Get('/old')
      changed(): string {
        return 'base changed';
      }

      @Get('/kept')
      kept(): string {
        return 'base kept';
      }
    }

    @Controller('/sub')
    class Sub extends Base {
      @Get('/new')
      override changed(): string {
        return 'sub changed';
      }

      override kept(): string {
        return 'sub kept';
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ controllers: [Sub, Base] })],
    });
    try {
      await app.start();
      for (const [url, result] of [
        ['/sub/new', 'sub changed'],
        ['/sub/kept', 'sub kept'],
        ['/base/old', 'base changed'],
        ['/base/kept', 'base kept'],
      ] as const) {
        const response = await app.inject({ method: 'GET', url });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toBe(result);
      }
      expect((await app.inject({ method: 'GET', url: '/sub/old' })).statusCode).toBe(404);
    } finally {
      await app.stop();
    }
  });

  it('uses the subclass service name and inherits the constructor tokens and optional indices together', async () => {
    @Injectable({ token: 'dep' })
    class Dependency {
      readonly label = 'resolved';
    }

    @Injectable({ token: 'base-service' })
    @Inject('dep', Optional('missing'))
    class Base {
      constructor(
        readonly dep: Dependency,
        readonly missing?: object,
      ) {}
    }

    class Service extends Base {}

    @Controller('/service')
    @Inject('Service')
    class Route {
      constructor(readonly service: Service) {}
      @Get('/')
      read(): object {
        return {
          label: this.service.dep?.label ?? 'missing',
          optional: this.service.missing === undefined,
        };
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DecoratorPlugin({ controllers: [Route], services: [Dependency, Service] }),
      ],
    });
    try {
      await app.start();
      expect(app.services.has('base-service')).toBe(false);
      const response = await app.inject({ method: 'GET', url: '/service' });
      expect(response.json()).toEqual({ label: 'resolved', optional: true });
    } finally {
      await app.stop();
    }
  });

  it('replaces a primary event, and calls an override with inherited ingress', async () => {
    const calls: string[] = [];
    class Base {
      @OnEvent('old')
      changed(): void {
        calls.push('base handler');
      }

      @OnEvent('kept')
      kept(): void {
        calls.push('base kept');
      }
    }

    class Sub extends Base {
      @OnEvent('new')
      override changed(): void {
        calls.push('sub handler');
      }

      override kept(): void {
        calls.push('sub kept');
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), EventsPlugin(), DecoratorPlugin({ ingress: [Sub] })],
    });
    try {
      await app.start();
      const events = app.services.get(CAPABILITIES.EVENTS);
      for (const type of ['old', 'new', 'kept']) {
        await events.publish({ type, id: type, occurredOn: new Date(0), data: {} });
      }
      expect(calls).toEqual(['sub handler', 'sub kept']);
    } finally {
      await app.stop();
    }
  });
  it('requires the child role and the inherited permission independently', async () => {
    @Controller('/base')
    @Roles('base-role')
    @Permissions('read')
    class Base {
      @Get('/')
      read(): object {
        return { ok: true };
      }
    }

    @Controller('/access')
    @Roles('child-role')
    class Child extends Base {}

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        AuthPlugin({
          jwt: { secret: 't'.repeat(40) },
          rbac: {
            roles: {
              'base-role': { permissions: ['read'] },
              'child-role': {},
              reader: { permissions: ['read'] },
            },
          },
        }),
        DecoratorPlugin({ controllers: [Child] }),
      ],
    });
    app.middleware.add(authMiddleware(), { priority: 100, name: 'auth' });
    try {
      await app.start();
      const jwt = app.services.get(CAPABILITIES.JWT);
      for (const [roles, status] of [
        [['child-role', 'reader'], 200],
        [['base-role'], 403],
        [['child-role'], 403],
      ] as const) {
        const token = await jwt.sign({ sub: 'test-user', roles: [...roles] });
        const response = await app.inject({
          method: 'GET',
          url: '/access',
          headers: {
            authorization: `Bearer ${token}`,
          },
        });
        expect(response.statusCode).toBe(status);
      }
    } finally {
      await app.stop();
    }
  });

  it('runs inherited ingress behaviors first on the replacement subscription', async () => {
    const calls: string[] = [];
    function behavior(label: string): IIngressBehavior {
      return {
        handle: (_message, next) => {
          calls.push(label);
          return next();
        },
      };
    }

    class Base {
      @Subscribe('old')
      @UseIngressBehaviors(behavior('base'))
      handle(): void {
        calls.push('base handler');
      }
    }

    class Child extends Base {
      @Subscribe('new')
      @UseIngressBehaviors(behavior('child'))
      override handle(): void {
        calls.push('child handler');
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin(), DecoratorPlugin({ ingress: [Child] })],
    });
    try {
      await app.start();
      const broker = app.services.get(CAPABILITIES.MESSAGING);
      await broker.publish('old', {});
      expect(calls).toEqual([]);
      await broker.publish('new', {});
      expect(calls).toEqual(['base', 'child', 'child handler']);
    } finally {
      await app.stop();
    }
  });

  it('binds an inherited ability and honors a nearer ability declaration', async () => {
    @Policy('base')
    class BasePolicy {
      @Ability({ anonymous: true })
      read(): boolean {
        return true;
      }

      @Ability({ anonymous: true })
      write(): boolean {
        return true;
      }
    }

    @Policy('child')
    class ChildPolicy extends BasePolicy {
      @Ability()
      override write(): boolean {
        return true;
      }
    }

    @Controller('/policy')
    class Route {
      @Get('/read')
      @RequirePolicy(ChildPolicy, 'read')
      read(): string {
        return 'read';
      }

      @Get('/write')
      @RequirePolicy(ChildPolicy, 'write')
      write(): string {
        return 'write';
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        AuthPlugin({ jwt: { secret: 't'.repeat(40) }, policies: [] }),
        DecoratorPlugin({ controllers: [Route], policies: [ChildPolicy] }),
      ],
    });
    try {
      await app.start();
      expect((await app.inject({ method: 'GET', url: '/policy/read' })).json()).toBe('read');
      expect((await app.inject({ method: 'GET', url: '/policy/write' })).statusCode).toBe(401);
    } finally {
      await app.stop();
    }
  });

  it('passes an inherited command through base and child pipeline behaviors', async () => {
    const calls: string[] = [];
    function behavior(label: string): IPipelineBehavior {
      return {
        handle: (_command, next) => {
          calls.push(label);
          return next();
        },
      };
    }

    class Base {
      @CommandHandler('run')
      @UsePipelineBehaviors(behavior('base'))
      run(): string {
        return 'base';
      }
    }

    class Child extends Base {
      @UsePipelineBehaviors(behavior('child'))
      override run(): string {
        calls.push('handler');
        return 'child';
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), CqrsPlugin(), DecoratorPlugin({ ingress: [Child] })],
    });
    try {
      await app.start();
      const commands = app.services.get(CAPABILITIES.COMMAND_BUS);
      await expect(commands.execute({ type: 'run', data: {} })).resolves.toBe('child');
      expect(calls).toEqual(['base', 'child', 'handler']);
    } finally {
      await app.stop();
    }
  });

  it.each(['duplicate', 'duplicate-name'] as const)(
    'uses the router refusal for an inherited %s',
    async (reason) => {
      @Controller('/base')
      class Base {
        @Get('/')
        @RouteName('inherited-name')
        read(): string {
          return 'base';
        }
      }
      class SamePath extends Base {}
      @Controller('/child')
      class DifferentPath extends Base {}
      const child = reason === 'duplicate' ? SamePath : DifferentPath;

      const app = createApplication({
        plugins: [RuntimePlugin(), DecoratorPlugin({ controllers: [Base, child] })],
      });
      try {
        await expect(app.start()).rejects.toMatchObject({ reason });
      } finally {
        await app.stop();
      }
    },
  );

  it('adds a response, a tag and a status to those of the overridden method', async () => {
    class Base {
      @Get('/a')
      @ApiTags('base')
      @ApiResponse({ status: 200, description: 'base 200' })
      @ApiResponse({ status: 404, description: 'base 404' })
      documented(): void {}

      @Get('/b')
      @Redirect('/x')
      moved(): void {}

      @Get('/c')
      @HttpCode(202)
      @ResponseHeader('Location', '/old')
      accepted(): void {}
    }
    @Controller('/own')
    class Own extends Base {
      @ApiTags('own', 'base')
      @ApiResponse({ status: 404, description: 'own 404' })
      override documented(): void {}

      @HttpCode(202)
      override moved(): void {}

      @Redirect('/y')
      override accepted(): void {}
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ controllers: [Own] })],
    });
    try {
      await app.start();
      const route = app.router.listRoutes().find(({ path }) => path === '/own/a');
      expect(JSON.stringify(route)).toContain('base 200');
      expect(JSON.stringify(route)).toContain('own 404');
      expect(JSON.stringify(route)).not.toContain('base 404');
      expect(route?.definition.schema?.tags).toEqual(['base', 'own']);
      const moved = await app.inject({ method: 'GET', url: '/own/b' });
      expect([moved.statusCode, moved.headers.get('location')]).toEqual([202, null]);
      const accepted = await app.inject({ method: 'GET', url: '/own/c' });
      expect([accepted.statusCode, accepted.headers.get('location')]).toEqual([302, '/y']);
    } finally {
      await app.stop();
    }
  });

  it('does not give an inherited list to another constructor in between', () => {
    @Inject('db')
    class Base {
      constructor(readonly db: object) {}
    }
    class Middle extends Base {
      constructor(
        readonly mailer: object,
        readonly extra: object,
      ) {
        super(extra);
      }
    }
    class Leaf extends Middle {}
    class Plain extends Base {}
    expect(metadataStore.getService(Leaf)?.inject).toBeUndefined();
    expect(metadataStore.getService(Plain)?.inject).toEqual(['db']);
  });

  it('requires an inject list when the subclass declares constructor parameters', async () => {
    @Inject(Optional('maybe'))
    class Base {
      constructor(readonly value?: object) {}
    }
    class Explicit extends Base {
      constructor(readonly dependency: object) {
        super(dependency);
      }
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ services: [Explicit] })],
    });
    try {
      await expect(app.start()).rejects.toThrow(/Explicit.*@Inject/);
    } finally {
      await app.stop();
    }
  });

  it('warns only for a class that inherits constructor parameters nothing supplies', async () => {
    class Base {
      constructor(readonly dep?: unknown) {}
    }
    class Child extends Base {}
    class GrandChild extends Child {}
    class Own extends Base {
      constructor() {
        super('value');
      }
    }
    @Inject('dep')
    class Injected extends Base {}
    class Plain {}
    class PlainChild extends Plain {}
    class Emitter extends EventEmitter {}
    class Failure extends Error {}
    @Injectable({ token: 'dep' })
    class Dep {}
    const warns: [string, unknown][] = [];
    const logger: ILogger = {
      level: 'warn',
      fatal() {},
      error() {},
      info() {},
      debug() {},
      trace() {},
      warn: (message, metadata) => void warns.push([message, metadata]),
      child: () => logger,
    };
    const { ctx } = createFakeContext({ logger });
    await DecoratorPlugin({
      services: [Dep, Child, GrandChild, Own, Injected, PlainChild, Emitter, Failure],
    }).register(ctx);
    const warning = (name: string): [string, unknown] => [
      'Inherited constructor takes parameters that may be undefined',
      { class: name, constructorOf: 'Base', hint: 'Add @Inject(...) to the class.' },
    ];
    expect(warns).toEqual([warning('Child'), warning('GrandChild')]);
  });

  it('starts a subclass with no constructor when @Inject names the base parameter', async () => {
    class Base {
      constructor(readonly dep: unknown) {}
    }
    @Injectable({ token: 'dep' })
    class Dep {
      readonly kind = 'dep';
    }
    @Injectable()
    @Inject('dep')
    class Child extends Base {}
    const { ctx, services } = createFakeContext();
    await DecoratorPlugin({ services: [Dep, Child] }).register(ctx);
    const dep = services.get('dep')?.[0] as Dep | undefined;
    const child = services.get('Child')?.[0] as Base | undefined;
    expect(dep?.kind).toBe('dep');
    expect(child?.dep).toBe(dep);
  });

  it('starts a subclass whose own constructor takes no parameters and supplies the base argument', async () => {
    class Base {
      constructor(readonly dep: unknown) {}
    }
    class Child extends Base {
      constructor() {
        super('value');
      }
    }
    const { ctx, services } = createFakeContext();
    await DecoratorPlugin({ services: [Child] }).register(ctx);
    expect((services.get('Child')?.[0] as Base | undefined)?.dep).toBe('value');
  });

  it('starts a subclass whose base parameters all have defaults', async () => {
    class Base {
      constructor(readonly dep: unknown = 'default') {}
    }
    class Child extends Base {}
    const { ctx, services } = createFakeContext();
    await DecoratorPlugin({ services: [Child] }).register(ctx);
    expect((services.get('Child')?.[0] as Base | undefined)?.dep).toBe('default');
  });

  it('starts a subclass whose base carries @Inject for its parameter', async () => {
    @Inject('dep')
    class Base {
      constructor(readonly dep: unknown) {}
    }
    @Injectable({ token: 'dep' })
    class Dep {
      readonly kind = 'dep';
    }
    class Child extends Base {}
    const { ctx, services } = createFakeContext();
    await DecoratorPlugin({ services: [Dep, Child] }).register(ctx);
    const dep = services.get('dep')?.[0] as Dep | undefined;
    expect((services.get('Child')?.[0] as Base | undefined)?.dep).toBe(dep);
  });

  it.each(['event', 'gateway', 'grpc'] as const)(
    'names the base HTTP declaration when registering %s ingress',
    async (family) => {
      const guard: MiddlewareFunction = (_ctx, next) => next();
      @UseGuards(guard)
      @Roles('staff')
      class Base {}

      @ApiTags('middle')
      class Middle extends Base {}

      class EventHandler extends Middle {
        @OnEvent('run')
        run(): void {}
      }

      @Gateway('/ws')
      class GatewayHandler extends Middle {}

      class GrpcHandler extends Middle {
        @GrpcMethod()
        run(): void {}
      }

      const target = { event: EventHandler, gateway: GatewayHandler, grpc: GrpcHandler }[family];
      const app = createApplication({
        plugins: [RuntimePlugin(), DecoratorPlugin({ ingress: [target] })],
      });
      try {
        await expect(app.start()).rejects.toThrow(
          family === 'grpc'
            ? 'GrpcHandler (declared on Base) uses @Roles on a gRPC service'
            : family === 'gateway'
              ? 'GatewayHandler (declared on Base) uses @Roles'
              : 'EventHandler (declared on Base) uses @UseGuards with non-HTTP ingress',
        );
      } finally {
        await app.stop();
      }
    },
  );

  it('keeps duplicate gateway event refusals for different method names', async () => {
    @Gateway('/ws')
    class Base {
      @OnMessage('shared')
      first(): void {}
    }

    class Child extends Base {
      @OnMessage('shared')
      second(): void {}
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ ingress: [Child] })],
    });
    try {
      await expect(app.start()).rejects.toThrow(
        /Child declares two @OnMessage\('shared'\) handlers \(first, second\)/,
      );
    } finally {
      await app.stop();
    }
  });
});
