import type { ContainerToken } from '@setu-ts/common';
import { beforeEach, describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  ClassProvider,
  Constructor,
  HandlerResult,
  IContainer,
  MiddlewareFunction,
  Provider,
  ProviderOptions,
  RouteDefinition,
  RouteHandler,
} from '@setu-ts/common';

import {
  ApiOperation,
  ApiResponse,
  ApiTags,
  Body,
  Controller,
  createDecorator,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Module,
  Params,
  Post,
  UseGuards,
  ValidateBody,
  Version,
} from '../../src/index.ts';
import type { SetuClassDecorator } from '../../src/index.ts';
import { DecoratorPlugin } from '../../src/plugin/decorator-plugin.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { createFakeContext } from '../fixtures/fake-context.ts';
import { createFakeFileSystem, createFakeRuntime } from '../fixtures/fake-runtime.ts';

const guardFn: MiddlewareFunction = () => {};
const otherGuardFn: MiddlewareFunction = () => {};

/** Extracts the RouteDefinition a plugin registered (always a RouteDefinition). */
function asRouteDef(route: unknown): RouteDefinition {
  return route as RouteDefinition;
}

/** A recording DI container for service-registration tests. */
function recordingContainer(): {
  container: IContainer;
  registered: { token: ContainerToken; provider: Provider<unknown>; options?: ProviderOptions }[];
} {
  const registered: {
    token: ContainerToken;
    provider: Provider<unknown>;
    options?: ProviderOptions;
  }[] = [];
  const instances = new Map<ContainerToken, unknown>();
  const container: IContainer = {
    register<T>(token: ContainerToken<T>, provider: Provider<T>, options?: ProviderOptions): void {
      const entry: {
        token: ContainerToken;
        provider: Provider<unknown>;
        options?: ProviderOptions;
      } = {
        token,
        provider: provider as Provider<unknown>,
      };
      if (options !== undefined) {
        entry.options = options;
      }
      registered.push(entry);
    },
    has(token: ContainerToken): boolean {
      return registered.some((r) => r.token === token);
    },
    resolve<T>(token: ContainerToken<T>): T {
      const entry = registered.find((r) => r.token === token);
      if (entry === undefined) {
        throw new Error(`not registered: ${token}`);
      }
      if (!instances.has(token)) {
        const cp = entry.provider as ClassProvider<unknown>;
        instances.set(token, new cp.useClass());
      }
      return instances.get(token) as T;
    },
    forRequest(): IContainer {
      return container;
    },
    dispose(): void {},
    createScope(): IContainer {
      return container;
    },
  };
  return { container, registered };
}

describe('DecoratorPlugin registration (integration)', () => {
  beforeEach(() => {
    metadataStore.clear();
  });

  it.each([
    { path: '/flags/old', schema: { deprecated: true } },
    { path: '/flags/hidden', schema: { excludeFromDocument: true } },
  ])(
    'keeps a schema whose only metadata is a document flag through DecoratorPlugin: $path',
    async ({ path, schema }) => {
      @Controller('/flags')
      class C {
        @Get('/old')
        @ApiOperation({ deprecated: true })
        old() {
          return [];
        }

        @Get('/hidden')
        @ApiOperation({ excludeFromDocument: true })
        hidden() {
          return [];
        }

        @Get('/false')
        @ApiOperation({ deprecated: false, excludeFromDocument: false })
        current() {
          return [];
        }
      }
      const app = createApplication({
        plugins: [RuntimePlugin(), DecoratorPlugin({ controllers: [C] })],
      });
      try {
        await app.start();
        const schemas = new Map(
          app.router.listRoutes().map((route) => [route.path, route.definition.schema]),
        );
        expect(schemas.get(path)).toEqual(schema);
        expect(schemas.get('/flags/false')).toBeUndefined();
      } finally {
        await app.stop();
      }
    },
  );

  it('registers the metadata store under CAPABILITIES.METADATA_STORE', async () => {
    @Controller('/x')
    class C {
      @Get('/')
      list() {
        return [];
      }
    }
    const { ctx, services } = createFakeContext();
    await DecoratorPlugin({ controllers: [C] }).register(ctx);
    expect(services.has(CAPABILITIES.METADATA_STORE)).toBe(true);
    expect(services.get(CAPABILITIES.METADATA_STORE)?.[0]).toBe(metadataStore);
  });

  it('registers routes from explicit controllers with joined paths', async () => {
    @Controller('/users')
    @Version('v1')
    class C {
      @Get('/')
      list() {
        return [];
      }
      @Post('/:id')
      create() {
        return null;
      }
    }
    const { ctx, routes } = createFakeContext();
    await DecoratorPlugin({ controllers: [C] }).register(ctx);
    // The version is a route property now: the kernel applies the strategy
    // (under `uri` it registers the same `/v1/...` path), so this fake router
    // sees the un-prefixed path plus the version.
    expect(routes.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /users', 'POST /users/:id']);
    expect(routes.map((r) => (r.route as RouteDefinition).version)).toEqual(['v1', 'v1']);
  });

  it('composes class- and method-level middleware in order', async () => {
    @Controller('/x')
    @UseGuards(guardFn)
    class C {
      @Get('/')
      @UseGuards(otherGuardFn)
      list() {
        return [];
      }
    }
    const { ctx, routes } = createFakeContext();
    await DecoratorPlugin({ controllers: [C] }).register(ctx);
    const def = asRouteDef(routes[0].route);
    expect(def.middleware).toEqual([guardFn, otherGuardFn]);
  });

  it('builds a RouteSchema from validation and OpenAPI metadata', async () => {
    const bodySchema = { type: 'object' };
    @Controller('/x')
    @ApiTags('users')
    class C {
      @Post('/')
      @ValidateBody(bodySchema)
      @ApiOperation({
        summary: 'Create',
        operationId: 'createUser',
        description: 'Creates a user.',
      })
      @ApiResponse({ status: 201, description: 'Created' })
      @Params(Body())
      create(body: unknown) {
        return body;
      }
    }
    const { ctx, routes } = createFakeContext();
    await DecoratorPlugin({ controllers: [C] }).register(ctx);
    const schema = asRouteDef(routes[0].route).schema;
    expect(schema?.body).toBe(bodySchema);
    expect(schema?.tags).toEqual(['users']);
    expect(schema?.summary).toBe('Create');
    expect(schema?.operationId).toBe('createUser');
    expect(schema?.description).toBe('Creates a user.');
    expect(schema?.response?.[201]).toMatchObject({ description: 'Created' });
  });

  it('checks the success status set by a decorated handler against its response declarations', async () => {
    const schema = { safeParse: () => ({ success: true, data: {} }) };
    @Controller('/orders')
    class Orders {
      @Post('/')
      @HttpCode(201)
      @ApiResponse({ status: 200, schema })
      create() {
        return { id: 1 };
      }
    }

    const application = createApplication({
      plugins: [
        RuntimePlugin(),
        DecoratorPlugin({ controllers: [Orders] }),
        {
          name: 'response-schema-provider',
          version: '1.0.0',
          provides: [CAPABILITIES.RESPONSE_SCHEMA],
          register(ctx) {
            ctx.services.register(CAPABILITIES.RESPONSE_SCHEMA, {
              compile: () => ({ shape: (body) => ({ success: true, value: body }) }),
            });
          },
        },
      ],
    });
    await application.start();
    try {
      const response = await application.inject({ method: 'POST', url: '/orders' });
      expect(response.statusCode).toBe(500);
    } finally {
      await application.stop();
    }
  });

  it('passes @ApiResponse content through to schema.response verbatim (M143l X3)', async () => {
    const content = { 'application/pdf': {} };
    @Controller('/files')
    class C {
      @Get('/download')
      @ApiResponse({ status: 200, content })
      download() {
        return null;
      }
    }
    const { ctx, routes } = createFakeContext();
    await DecoratorPlugin({ controllers: [C] }).register(ctx);
    const resp = asRouteDef(routes[0].route).schema?.response?.[200];
    expect(resp).toEqual({ content });
    expect((resp as { content?: unknown }).content).toBe(content);
  });

  it('omits the content key from schema.response when @ApiResponse has no content (M143l X3)', async () => {
    @Controller('/files')
    class C {
      @Get('/download')
      @ApiResponse({ status: 200, description: 'ok' })
      download() {
        return null;
      }
    }
    const { ctx, routes } = createFakeContext();
    await DecoratorPlugin({ controllers: [C] }).register(ctx);
    const resp = asRouteDef(routes[0].route).schema?.response?.[200] as Record<string, unknown>;
    expect(resp.description).toBe('ok');
    expect('content' in resp).toBe(false);
  });

  it('carries schema for operation-id-only and description-only decorators', async () => {
    @Controller('/operations')
    class Operations {
      @Get('/id')
      @ApiOperation({ operationId: 'listOperations' })
      list() {
        return [];
      }

      @Get('/description')
      @ApiOperation({ description: 'Only a description.' })
      describe() {
        return [];
      }
    }
    const { ctx, routes } = createFakeContext();
    await DecoratorPlugin({ controllers: [Operations] }).register(ctx);
    expect(asRouteDef(routes[0].route).schema).toEqual({ operationId: 'listOperations' });
    expect(asRouteDef(routes[1].route).schema).toEqual({ description: 'Only a description.' });
  });

  it('registers services without a container by instantiation', async () => {
    @Injectable({ token: 'user-service' })
    class UserService {
      greet() {
        return 'hi';
      }
    }
    const { ctx, services } = createFakeContext();
    await DecoratorPlugin({ services: [UserService] }).register(ctx);
    expect(services.has('user-service')).toBe(true);
    const svc = services.get('user-service')?.[0] as { greet(): string } | undefined;
    expect(svc?.greet()).toBe('hi');
  });

  it('registers an imported module provider before its controller', async () => {
    @Injectable({ token: 'greeting-service' })
    class GreetingService {
      greeting(): string {
        return 'hello';
      }
    }

    @Controller('/greetings')
    @Inject('greeting-service')
    class GreetingController {
      constructor(readonly service: GreetingService) {}

      @Get('/')
      index(): { message: string } {
        return { message: this.service.greeting() };
      }
    }

    @Module({ providers: [GreetingService], controllers: [GreetingController] })
    class GreetingModule {}

    @Module({ imports: [GreetingModule] })
    class AppModule {}

    const { ctx, routes, services } = createFakeContext();
    await DecoratorPlugin({ modules: [AppModule] }).register(ctx);

    expect(services.has('greeting-service')).toBe(true);
    expect(routes.map((route) => route.path)).toEqual(['/greetings']);
  });

  it('deduplicates a module reached through a diamond and terminates a cycle', async () => {
    @Injectable({ token: 'shared' })
    class Shared {}
    @Module({ providers: [Shared] })
    class SharedModule {}
    @Module({ imports: [SharedModule] })
    class LeftModule {}
    @Module({ imports: [SharedModule] })
    class RightModule {}
    @Module({ imports: [LeftModule, RightModule] })
    class RootModule {}

    const { ctx, services } = createFakeContext();
    await DecoratorPlugin({ modules: [RootModule] }).register(ctx);
    expect(services.get('shared')).toHaveLength(1);

    metadataStore.mergeModule(LeftModule, { imports: [RootModule] });
    const cyclic = createFakeContext();
    await DecoratorPlugin({ modules: [RootModule] }).register(cyclic.ctx);
    expect(cyclic.services.get('shared')).toHaveLength(1);
  });

  it('rejects a service with required constructor arguments and no Inject declaration', async () => {
    @Injectable({ token: 'broken' })
    class BrokenService {
      constructor(_dependency: unknown) {}
    }

    const { ctx } = createFakeContext();
    await expect(DecoratorPlugin({ services: [BrokenService] }).register(ctx)).rejects.toThrow(
      'BrokenService has 1 required constructor parameter(s) but no `@Inject(...)` declaration',
    );
  });

  it('registers services with a DI container', async () => {
    @Injectable({ scope: 'singleton', token: 'repo' })
    @Inject('database')
    class Repository {
      constructor(_db: unknown = null) {}
    }
    const { container, registered } = recordingContainer();
    const { ctx } = createFakeContext({ container });
    await DecoratorPlugin({ services: [Repository] }).register(ctx);
    const repoEntry = registered.find((r) => r.token === 'repo');
    expect(repoEntry).toBeDefined();
    expect((repoEntry?.provider as ClassProvider<unknown>).inject).toEqual(['database']);
    expect(repoEntry?.options?.scope).toBe('singleton');
  });

  it('injects parameter-level @Inject arguments in order on the registry path', async () => {
    @Injectable({ token: 'repo' })
    @Inject('database', 'logger')
    class Repository {
      constructor(
        readonly db: unknown,
        readonly logger: unknown,
      ) {}
    }
    const { ctx, services } = createFakeContext();
    ctx.services.register('database', { kind: 'db' });
    ctx.services.register('logger', { kind: 'log' });
    await DecoratorPlugin({ services: [Repository] }).register(ctx);
    const repo = services.get('repo')?.[0] as Repository | undefined;
    // Order is the assertion: a reversed token list would swap these two.
    expect(repo?.db).toEqual({ kind: 'db' });
    expect(repo?.logger).toEqual({ kind: 'log' });
  });

  it('passes parameter-level tokens as ClassProvider.inject on the container path', async () => {
    @Injectable({ scope: 'transient', token: 'repo' })
    @Inject('database', 'logger')
    class Repository {
      constructor(
        readonly db: unknown,
        readonly logger: unknown,
      ) {}
    }
    const { container, registered } = recordingContainer();
    const { ctx } = createFakeContext({ container });
    await DecoratorPlugin({ services: [Repository] }).register(ctx);
    const entry = registered.find((r) => r.token === 'repo');
    expect((entry?.provider as ClassProvider<unknown>).inject).toEqual(['database', 'logger']);
    expect(entry?.options?.scope).toBe('transient');
  });

  it('injects a parameter-decorated controller from the registry', async () => {
    @Controller('/x')
    @Inject('database')
    class C {
      constructor(readonly db: unknown) {}
      @Get('/')
      list() {
        return this.db;
      }
    }
    const { ctx, routes } = createFakeContext();
    ctx.services.register('database', { kind: 'db' });
    await DecoratorPlugin({ controllers: [C] }).register(ctx);
    expect(routes).toHaveLength(1);
  });

  it('injects only the arguments the @Inject list names', () => {
    // The class-position list is positional and cannot have gaps, so the
    // legacy "parameter N has no @Inject token" refusal has no reachable input
    // any more. A list shorter than the constructor simply leaves the trailing
    // arguments undefined, which is what a positional list means.
    @Injectable({ token: 'partial' })
    @Inject('logger')
    class PartialService {
      constructor(
        readonly logger: unknown,
        readonly extra?: unknown,
      ) {}
    }
    expect(metadataStore.getService(PartialService)?.inject).toEqual(['logger']);
  });

  it('replays custom decorators against registered DecoratorHandlers', async () => {
    const seen: { target: object; propertyKey?: string; ttl: unknown }[] = [];
    @Controller('/x')
    class C {
      @Get('/')
      @createDecorator('cache:cacheable', { ttl: 60 })
      list() {
        return [];
      }
    }
    const { ctx } = createFakeContext();
    ctx.decorators.register('cache:cacheable', (metadata, target, propertyKey) => {
      const entry: { target: object; propertyKey?: string; ttl: unknown } = {
        target,
        ttl: metadata['ttl'],
      };
      if (propertyKey !== undefined) {
        entry.propertyKey = propertyKey;
      }
      seen.push(entry);
    });
    await DecoratorPlugin({ controllers: [C] }).register(ctx);
    expect(seen).toHaveLength(1);
    expect(seen[0].ttl).toBe(60);
    expect(seen[0].propertyKey).toBe('list');
  });

  it('decorators are inert without the plugin (no routes registered)', () => {
    @Controller('/inert')
    class C {
      @Get('/')
      list() {
        return [];
      }
    }
    // The decorator wrote to the store, but no plugin reads it.
    expect(metadataStore.hasController(C)).toBe(true);
    const { routes } = createFakeContext();
    // No DecoratorPlugin().register(ctx) call.
    expect(routes).toEqual([]);
  });

  it('decorator route matches the equivalent programmatic route (one impl)', async () => {
    const bodySchema = { type: 'object' };
    @Controller('/x')
    class C {
      @Post('/')
      @ValidateBody(bodySchema)
      @UseGuards(guardFn)
      @Params(Body())
      create(body: unknown) {
        return body;
      }
    }
    const { ctx, routes } = createFakeContext();
    await DecoratorPlugin({ controllers: [C] }).register(ctx);
    const decoratorDef = asRouteDef(routes[0].route);

    const programmaticHandler: RouteHandler = () =>
      ({ __handlerResult: true }) as unknown as HandlerResult;
    const programmaticDef: RouteDefinition = {
      handler: programmaticHandler,
      middleware: [guardFn],
      schema: { body: bodySchema },
    };
    expect(decoratorDef.middleware).toEqual(programmaticDef.middleware);
    expect(decoratorDef.schema?.body).toBe(programmaticDef.schema?.body);
  });

  // Node always grants a real `import()` of a `file://` URL, so the default
  // discovery importer runs here unguarded (M111b; it was Deno-permission gated).
  it('consumes autoDiscover + controllersPath (real import path)', async () => {
    const sampleDir = new URL('../fixtures/discovery-sample/', import.meta.url).pathname.replace(
      /\/$/,
      '',
    );
    const fs = createFakeFileSystem({ [`${sampleDir}/user-controller.ts`]: '' });
    const runtime = createFakeRuntime({ fs });
    const { ctx, routes } = createFakeContext({ runtime });
    await DecoratorPlugin({ autoDiscover: true, controllersPath: sampleDir }).register(ctx);
    expect(routes.some((r) => r.method === 'GET' && r.path === '/discovered')).toBe(true);
  });

  it('skips a non-controller class passed in the controllers list', async () => {
    class NotAController {
      hello() {
        return 'hi';
      }
    }
    const { ctx, routes } = createFakeContext();
    await DecoratorPlugin({ controllers: [NotAController as unknown as Constructor] }).register(
      ctx,
    );
    expect(routes).toEqual([]);
  });

  it('refuses a method-only route decorator applied at class position, naming the class without the reserved key', async () => {
    // TypeScript rejects `@Get('/orphan')` on a class; a JavaScript caller can
    // still apply it there. The record lands under the reserved class-position
    // key, and the refusal must name the class and the position — never the
    // reserved key, whose NUL byte a terminal shows invisibly and some log
    // sinks truncate at.
    const atClassLevel = (decorator: unknown): SetuClassDecorator =>
      decorator as SetuClassDecorator;

    @atClassLevel(Get('/orphan'))
    @Controller('/class-position-route')
    class ClassPositionRoute {
      list(): number[] {
        return [];
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ controllers: [ClassPositionRoute] })],
    });
    let error: unknown;
    try {
      await app.start();
    } catch (caught) {
      error = caught;
    } finally {
      await app.stop();
    }
    expect(error).toBeInstanceOf(Error);
    const message = error instanceof Error ? error.message : String(error);
    expect(message).toContain('ClassPositionRoute');
    expect(message).toContain('class position');
    expect(message).not.toContain('\u0000');
  });
});
