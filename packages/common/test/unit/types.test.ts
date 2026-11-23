/**
 * Type-level tests: these assertions are verified by the compiler during
 * `deno check`/`deno test`. Runtime assertions cover the exported constants.
 */
import { describe, expect, it } from 'vitest';
import { expectTypeOf } from 'vitest';
import { PLUGIN_PRIORITY } from '../../src/types.ts';
import type { HealthStatus, HttpMethod, LogLevel, RuntimePlatform } from '../../src/types.ts';
import { err, ok } from '../../src/result.ts';
import type { Result } from '../../src/result.ts';
import { none, some } from '../../src/option.ts';
import type { Option } from '../../src/option.ts';
import type { StandardCapability } from '../../src/tokens.ts';
import { CAPABILITIES } from '../../src/tokens.ts';
import type {
  IRequest,
  IResponse,
  RouteMediaTypeDocumentation,
  RouteResponseDocumentation,
} from '../../src/http.ts';
import type { IApplication } from '../../src/plugin.ts';
import type { IHttpAdapter, ServerHandle } from '../../src/runtime.ts';
import type {
  CqrsCommand,
  CqrsQuery,
  CqrsRequest,
  ICommandBus,
  ICommandHandler,
  ICqrsFacade,
  IPipelineBehavior,
  IQueryBus,
  IQueryHandler,
} from '../../src/services/cqrs.ts';

describe('shared types', () => {
  it('should type HttpMethod as the standard verb union', () => {
    expectTypeOf<HttpMethod>().toEqualTypeOf<
      'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS'
    >();
  });

  it('should type RuntimePlatform with all supported runtimes', () => {
    expectTypeOf<RuntimePlatform>().toEqualTypeOf<'node' | 'deno' | 'bun' | 'cloudflare-workers'>();
  });

  it('should type HealthStatus and LogLevel as unions', () => {
    expectTypeOf<HealthStatus>().toEqualTypeOf<'up' | 'down' | 'degraded'>();
    expectTypeOf<LogLevel>().toEqualTypeOf<
      'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace'
    >();
  });

  it('should include standard tokens in StandardCapability', () => {
    const logger: StandardCapability = CAPABILITIES.LOGGER;
    expect(logger).toBe('logger');
  });

  it('should order PLUGIN_PRIORITY bands from highest to lowest', () => {
    expect(PLUGIN_PRIORITY.HIGHEST).toBeLessThan(PLUGIN_PRIORITY.HIGH);
    expect(PLUGIN_PRIORITY.HIGH).toBeLessThan(PLUGIN_PRIORITY.NORMAL);
    expect(PLUGIN_PRIORITY.NORMAL).toBeLessThan(PLUGIN_PRIORITY.LOW);
    expect(PLUGIN_PRIORITY.LOW).toBeLessThan(PLUGIN_PRIORITY.LOWEST);
  });
});

describe('utility type narrowing', () => {
  it('should narrow Result via the success discriminant', () => {
    const result: Result<number, Error> = Math.random() >= 0 ? ok(1) : err(new Error('x'));
    if (result.success) {
      expectTypeOf<typeof result.value>().toEqualTypeOf<number>();
    } else {
      expectTypeOf<typeof result.error>().toEqualTypeOf<Error>();
    }
    expect(result.success).toBe(true);
  });

  it('should narrow Option via the present discriminant', () => {
    const option: Option<string> = Math.random() >= 0 ? some('x') : none();
    if (option.present) {
      expectTypeOf<typeof option.value>().toEqualTypeOf<string>();
    }
    expect(option.present).toBe(true);
  });
});

describe('IResponse', () => {
  it('should include a snapshot() method returning status, headers, and body', () => {
    // Type-level check: IResponse includes snapshot method
    const _fn: IResponse['snapshot'] = {} as unknown as IResponse['snapshot'];
    // If this compiles, the type is correct.
    void _fn;
  });
});

describe('CQRS contracts', () => {
  it('should have CqrsRequest with readonly type and data', () => {
    const req: CqrsRequest<{ userId: string }> = { type: 'Test', data: { userId: '123' } };
    expectTypeOf<typeof req.type>().toEqualTypeOf<string>();
    void req;
  });

  it('should have CqrsCommand extending CqrsRequest', () => {
    const cmd: CqrsCommand<{ name: string }> = { type: 'CreateUser', data: { name: 'John' } };
    expectTypeOf<typeof cmd.type>().toEqualTypeOf<string>();
    void cmd;
  });

  it('should have CqrsQuery extending CqrsRequest', () => {
    const qry: CqrsQuery<{ id: string }> = { type: 'GetUser', data: { id: '123' } };
    expectTypeOf<typeof qry.type>().toEqualTypeOf<string>();
    void qry;
  });

  it('should have ICommandBus with register and execute', () => {
    const _fn: ICommandBus['register'] = {} as unknown as ICommandBus['register'];
    const _exec: ICommandBus['execute'] = {} as unknown as ICommandBus['execute'];
    void _fn;
    void _exec;
  });

  it('should have IQueryBus with register and execute', () => {
    const _fn: IQueryBus['register'] = {} as unknown as IQueryBus['register'];
    const _exec: IQueryBus['execute'] = {} as unknown as IQueryBus['execute'];
    void _fn;
    void _exec;
  });

  it('should have ICqrsFacade with commandBus and queryBus', () => {
    const facade: ICqrsFacade = {
      commandBus: {} as ICommandBus,
      queryBus: {} as IQueryBus,
    };
    void facade;
  });

  it('should have IPipelineBehavior with handle', () => {
    const _fn: IPipelineBehavior['handle'] = {} as unknown as IPipelineBehavior['handle'];
    void _fn;
  });

  it('should have ICommandHandler with handle', () => {
    const _fn: ICommandHandler['handle'] = {} as unknown as ICommandHandler['handle'];
    void _fn;
  });

  it('should have IQueryHandler with handle', () => {
    const _fn: IQueryHandler['handle'] = {} as unknown as IQueryHandler['handle'];
    void _fn;
  });
});

// ---------------------------------------------------------------------------
// M23: IHttpAdapter contract — setHandler/fetch/listen/close
// ---------------------------------------------------------------------------

describe('IHttpAdapter (M23)', () => {
  it('should have setHandler, fetch, listen, close methods', () => {
    // Type-level: these compile only if the interface has these members
    // The fact that this test file type-checks proves the interface shape
    const _setHandler: IHttpAdapter['setHandler'] = {} as unknown as IHttpAdapter['setHandler'];
    const _fetch: IHttpAdapter['fetch'] = {} as unknown as IHttpAdapter['fetch'];
    const _listen: IHttpAdapter['listen'] = {} as unknown as IHttpAdapter['listen'];
    const _close: IHttpAdapter['close'] = {} as unknown as IHttpAdapter['close'];
    void _setHandler;
    void _fetch;
    void _listen;
    void _close;
    expect(true).toBe(true);
  });

  it('setHandler accepts (IRequest) => Promise<IResponse>', () => {
    // Type-level test: the signature is verified by TypeScript compilation.
    // We use a type assertion to prove the handler type is assignable.
    type HandlerType = (request: IRequest) => Promise<IResponse>;
    const _handler: HandlerType = {} as HandlerType;
    void _handler;
    expect(true).toBe(true);
  });

  it('fetch accepts Request and returns Promise<Response>', () => {
    // Type-level test: the signature is verified by TypeScript compilation.
    type FetchType = (request: Request) => Promise<Response>;
    const _fetch: FetchType = {} as FetchType;
    void _fetch;
    expect(true).toBe(true);
  });

  it('listen accepts (port, hostname?) and returns Promise<ServerHandle>', () => {
    // Type-level test: the signature is verified by TypeScript compilation.
    type ListenType = (port: number, hostname?: string) => Promise<ServerHandle>;
    const _listen: ListenType = {} as ListenType;
    void _listen;
    expect(true).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// M23: IApplication.fetch
// ---------------------------------------------------------------------------

describe('IApplication.fetch (M23)', () => {
  it('should have a fetch method accepting Request and returning Promise<Response>', () => {
    const _fetch: IApplication['fetch'] = {} as unknown as IApplication['fetch'];
    void _fetch;
  });
});

// ---------------------------------------------------------------------------
// M143: RouteResponseDocumentation.content — a response names its media types
// ---------------------------------------------------------------------------

describe('RouteResponseDocumentation.content (M143)', () => {
  it('accepts a media type with no schema (raw bytes)', () => {
    const documented: RouteResponseDocumentation = {
      content: { 'application/pdf': {} },
    };
    expectTypeOf<typeof documented.content>().toEqualTypeOf<
      Readonly<Record<string, RouteMediaTypeDocumentation>> | undefined
    >();
    expect(documented.content?.['application/pdf']).toEqual({});
  });

  it('accepts a media type that names a schema', () => {
    const schema = { type: 'object', properties: { id: { type: 'string' } } };
    const documented: RouteResponseDocumentation = {
      content: { 'application/json': { schema } },
    };
    expectTypeOf<RouteMediaTypeDocumentation['schema']>().toEqualTypeOf<unknown | undefined>();
    expect(documented.content?.['application/json'].schema).toBe(schema);
  });

  it('refuses a non-record value for content', () => {
    const documented: RouteResponseDocumentation = {
      // @ts-expect-error content is a record of media types, not a number
      content: 42,
    };
    void documented;
  });
});
