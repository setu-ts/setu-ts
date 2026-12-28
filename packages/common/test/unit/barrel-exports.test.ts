/**
 * Barrel-export assertions for the registry factory arm and the validation brand.
 *
 * A re-export file is fully covered merely by being loaded, so only an
 * assertion that names the symbols from the barrel catches a dropped export
 * (the M56 defect class).
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

it('exports the route middleware scanner', async () => {
  const common = await import('../../src/index.ts');
  expect(common.routeMiddlewareOf({ handler: (ctx) => ctx.response.text('ok') })).toEqual([]);
});
import * as common from '../../src/index.ts';

it('exports audit scope options consumed by the shared audit writer', async () => {
  const calls: unknown[] = [];
  const options: common.AuditLogOptions = {
    scope: {
      getRepository: () => ({
        create: (row) => {
          calls.push(row);
          return Promise.resolve(row);
        },
      }),
    },
  };
  const logger: common.IAuditLogger = {
    log: async (entry, init) => {
      await init?.scope?.getRepository('trail').create({ action: entry.action });
    },
  };
  await logger.log({ action: 'create', resource: 'record', result: 'success' }, options);
  expect(calls).toEqual([{ action: 'create' }]);
});

it('exports the database problem identities and portable errors', () => {
  expect(common.ERROR_TYPE_BASE).toBe('https://setu-ts.dev/errors');
  expect(Object.keys(common.DATABASE_PROBLEM_TYPES)).toHaveLength(13);
  expect(new common.DuplicateKeyError('duplicate')).toBeInstanceOf(Error);
  expect(new common.InvalidFieldValueError('Account')).toBeInstanceOf(Error);
});

it('exports the request-bound token constructor', () => {
  expect(common.requestServiceToken('module.counter')).toBe('module.counter');
});

it('exports the shared OpenAPI service contract', () => {
  const service: common.IOpenApiService = {
    getSpec: () => ({ openapi: '3.1.0', paths: {} }),
    getDocument: () => ({ openapi: '3.1.0', paths: {} }),
    addSchema: () => {},
  };
  expect(service.getSpec()).toEqual({ openapi: '3.1.0', paths: {} });
});
import type { RequestOrigin } from '../../src/index.ts';
import type { HealthIndicatorOptions, IHealthApi, IHealthService } from '../../src/index.ts';

it('exports typed container tokens and dependency entries', () => {
  const token: common.InjectionToken<number> = common.createToken<number>('count');
  const key: common.ContainerToken<number> = token;
  const dependency: common.InjectEntry = { token: key, optional: true };
  expect(dependency.token).toBe(token);
});

it('exports optional health readiness contracts from the barrel', async () => {
  const options: HealthIndicatorOptions = { readiness: false };
  const indicator: common.IHealthIndicator = {
    name: 'mail',
    readiness: options.readiness!,
    check: () => Promise.resolve({ status: 'down' }),
  };
  const calls: HealthIndicatorOptions[] = [];
  const register: IHealthApi['register'] & IHealthService['registerIndicator'] = (
    _name,
    _check,
    supplied,
  ) => {
    calls.push(supplied ?? {});
  };
  register(indicator.name, indicator.check);
  register(indicator.name, indicator.check, options);
  expect(calls).toEqual([{}, { readiness: false }]);
  expect(indicator.readiness).toBe(false);
  expect(await indicator.check()).toEqual({ status: 'down' });
});

describe('public request origin exports', () => {
  it('exports the origin accessors, key and return type', () => {
    const origin: RequestOrigin = {
      protocol: 'https',
      host: 'example.com',
      origin: 'https://example.com',
    };
    expect(common.REQUEST_ORIGIN_STATE_KEY).toBe('http-security-plugin:request-origin');
    expect(typeof common.requestOriginOf).toBe('function');
    expect(typeof common.publicRequestUrl).toBe('function');
    expect(origin.protocol).toBe('https');
  });
});
it('exports the portable key and cursor refusals', () => {
  expect(typeof common.PrimaryKeyChangeError).toBe('function');
  expect(typeof common.assertPrimaryKeyUnchanged).toBe('function');
  expect(typeof common.InvalidCursorError).toBe('function');
});
import type { ReconnectMode, ReconnectSupervisorOptions } from '../../src/index.ts';

describe('shared reconnect exports', () => {
  it('exports the supervisor and backoff helper with their option types', () => {
    const mode: ReconnectMode = 'observe';
    const options: ReconnectSupervisorOptions = {
      mode,
      runtime: {} as common.IRuntimeServices,
      attachFaultListener: () => () => {},
    };
    expect(new common.ReconnectSupervisor(options).faulted).toBe(false);
    expect(typeof common.fullJitterDelay).toBe('function');
  });
});
import type { WritePrecondition, WritePreconditionCheck } from '../../src/index.ts';

describe('portable write precondition exports', () => {
  it('exports the type and validator', () => {
    const where: WritePrecondition = { status: 'pending', attempts: 1 };
    const checked: WritePreconditionCheck<undefined> = common.checkWritePrecondition(where);
    expect(checked).toEqual({ ok: true, where, data: undefined });
  });
});
import type {
  HealthCheckResult,
  IHealthIndicator,
  IServiceRegistry,
  SerializedError,
} from '../../src/index.ts';
import type {
  JsonValue,
  RegistryFactory,
  RouteResponseMetadata,
  RouteValidationMetadata,
  SessionView,
} from '../../src/index.ts';
import type {
  BehaviorLike,
  IIngressBehavior,
  IngressContext,
  IngressKind,
} from '../../src/index.ts';
import type { WebSocketGuardDecision, WebSocketUpgradeGuard } from '../../src/index.ts';
import type { TraceparentSource } from '../../src/index.ts';

describe('@setu-ts/common barrel — registry factory arm', () => {
  it('exports the shared diagnostics alias predicate', () => {
    expect(typeof common.hasForbiddenAliasCharacter).toBe('function');
  });

  it('exports TraceparentSource as a type', () => {
    const source: TraceparentSource = {
      traceId: '0123456789abcdef0123456789abcdef',
      spanId: '0123456789abcdef',
      traceFlags: '01',
    };
    expect(source.traceFlags).toBe('01');
  });

  it('exports resolveRegistryEntry as a function', () => {
    expect(common.resolveRegistryEntry).toBeDefined();
    expect(typeof common.resolveRegistryEntry).toBe('function');
  });

  it('resolveRegistryEntry resolved from the barrel behaves like the direct import', () => {
    const instance: IHealthIndicator = {
      name: 'widget',
      check: (): Promise<HealthCheckResult> => Promise.resolve({ status: 'up' }),
    };
    const services = {} as IServiceRegistry;

    expect(common.resolveRegistryEntry(instance, services, 'label')).toBe(instance);
  });

  it('exports the RegistryFactory type (declared against the barrel)', () => {
    // Compile-time: the type resolves from the barrel and a zero-parameter
    // function is assignable to it (M63 D6 — an unused parameter would fail the
    // generated project's own lint, so the emitted factory takes none).
    const factory: RegistryFactory<IHealthIndicator> = () => ({
      name: 'widget',
      check: (): Promise<HealthCheckResult> => Promise.resolve({ status: 'up' }),
    });

    expect(factory).toBeDefined();
  });
  it('exports the validation-metadata brand (M70m/X11-5)', () => {
    expect(typeof common.VALIDATION_METADATA).toBe('symbol');
    expect(typeof common.withValidationMetadata).toBe('function');
    expect(typeof common.validationMetadataOf).toBe('function');
  });

  it('exports the RouteValidationMetadata type (declared against the barrel)', () => {
    // Compile-time, and declared against the BARREL rather than the concrete
    // module: dropping the re-export stops this file compiling. A runtime
    // assertion cannot see a type at all.
    const metadata: RouteValidationMetadata = { target: 'body', schema: { kind: 'zod' } };

    expect(metadata.target).toBe('body');
  });

  it('exports the response-status brand (M97b)', () => {
    expect(typeof common.RESPONSE_METADATA).toBe('symbol');
    expect(typeof common.withResponseMetadata).toBe('function');
    expect(typeof common.responseMetadataOf).toBe('function');
  });

  it('exports the RouteResponseMetadata type (declared against the barrel)', () => {
    // Compile-time, and declared against the BARREL: dropping the re-export
    // stops this file compiling, which no runtime assertion could see.
    const metadata: RouteResponseMetadata = { status: 201 };

    expect(metadata.status).toBe(201);
  });

  it('exports the JsonValue type (declared against the barrel) (M74/X3-8)', () => {
    // Declared against the BARREL, not `types.ts`: dropping the re-export stops
    // this file compiling, which no runtime assertion could detect (the M56
    // defect class). `SseMessage.data` is typed with it, so an application that
    // wants to annotate a payload before publishing needs the name exported.
    const payload: JsonValue = { build: 412, tags: ['live'], note: undefined };

    expect(JSON.stringify(payload)).toBe('{"build":412,"tags":["live"]}');
  });

  it('exports the additive serialized-error diagnostics through the barrel', () => {
    const error: SerializedError = {
      name: 'Error',
      message: 'transaction failed',
      classifiers: { code: '40001' },
      errors: [{ name: 'Error', message: 'retry exhausted' }],
      omittedErrorCount: 2,
    };

    expect(error.classifiers?.code).toBe('40001');
    expect(error.errors?.[0]?.message).toBe('retry exhausted');
    expect(error.omittedErrorCount).toBe(2);
  });
});

describe('@setu-ts/common barrel — M96 redaction', () => {
  it('exports the redaction surface without exposing the internal matcher', () => {
    expect(typeof common.createRedactionService).toBe('function');
    expect(typeof common.createMaskRedactor).toBe('function');
    expect(typeof common.eraseRedactor).toBe('function');
    expect(common.DATA_CLASSIFICATIONS.SECRET).toBe('secret');
    expect('createFieldMatcher' in common).toBe(false);
    expect('REDACTION' in common.CAPABILITIES).toBe(false);
  });

  it('exports FieldRedaction and accepts both policy field value forms (M101h)', () => {
    // Compile-time: both arms assign to `RedactionPolicy.fields`, and the type
    // resolves from the BARREL — dropping the re-export stops this compiling.
    const stringValued: import('../../src/index.ts').RedactionPolicy = {
      fields: { 'user.email': 'pii' },
    };
    const objectValued: import('../../src/index.ts').RedactionPolicy = {
      fields: {
        'user.email': { classification: 'pii', redactor: common.createMaskRedactor({ keep: 4 }) },
        'user.name': { classification: 'pii' },
      },
    };
    const fieldRedaction: import('../../src/index.ts').FieldRedaction = {
      classification: 'secret',
    };

    expect(stringValued.fields['user.email']).toBe('pii');
    expect(objectValued.fields['user.name']).toEqual({ classification: 'pii' });
    expect(fieldRedaction.classification).toBe('secret');
    // `FieldRedaction` is a type-only export, so it has no runtime presence.
    expect('FieldRedaction' in common).toBe(false);
  });
});

describe('@setu-ts/common barrel — M94b form body', () => {
  it('exports the seven form symbols from the barrel', () => {
    expect(typeof common.parseFormBody).toBe('function');
    expect(typeof common.formEncodingOf).toBe('function');
    expect(typeof common.UnsupportedFormEncodingError).toBe('function');

    // Type-level: declared against the BARREL, not the concrete module —
    // dropping a re-export stops this file compiling, which no runtime
    // assertion could detect (the M56 defect class).
    const body: import('../../src/index.ts').FormBody = common.parseFormBody(
      new TextEncoder().encode('a=1'),
      'application/x-www-form-urlencoded',
    );
    const encoding: import('../../src/index.ts').FormEncoding | undefined = common.formEncodingOf(
      'application/x-www-form-urlencoded',
    );
    const file: import('../../src/index.ts').FormFile = {
      filename: 'a.txt',
      mimeType: 'text/plain',
      data: new Uint8Array(1),
    };
    const value: import('../../src/index.ts').FormValue | undefined = body.get('a');

    expect(encoding).toBe('urlencoded');
    expect(file.data.byteLength).toBe(1);
    expect(value).toBe('1');
  });

  it('does NOT export the internal parser — pinning §3.3', () => {
    // `parseFormBody` is the only public entry to form parsing; exporting the
    // internal parser too would leave it with no consumer outside
    // `parseFormBody` and its own test — the dead-surface rule. A later
    // "symmetry" export fails HERE, naming why.
    expect('parseMultipart' in common).toBe(false);
    expect('ParsedPart' in common).toBe(false);
  });
});

/**
 * Strict identity check: `true` only when `A` and `B` are the same type
 * (mutually assignable in the identity sense), so the pinned shape below fails
 * on any added, removed, or re-typed member.
 */
type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

// Compile-time: `SessionView` resolves from the barrel and its shape is pinned
// (M73). Dropping the re-export or widening the projection stops this file
// compiling — a type-only export is invisible to every runtime assertion.
const sessionViewShapePinned: Equals<
  SessionView,
  { readonly id: string; readonly data: Readonly<Record<string, unknown>> }
> = true;

describe('@setu-ts/common barrel — SessionView (M73)', () => {
  it('exports the SessionView type with the committed shape (declared against the barrel)', () => {
    expect(sessionViewShapePinned).toBe(true);
  });
});

describe('@setu-ts/common barrel — M79 portable data-access contract', () => {
  it('exports the cursor contract symbols from the barrel', () => {
    // Type-level: these imports succeed only if the barrel re-exports the names.
    const _entityKey: import('../../src/index.ts').EntityKey = 'id';
    const _pageResult: import('../../src/index.ts').PageResult = { rows: [], nextCursor: null };
    const _cursorPayload: import('../../src/index.ts').CursorPayload = {
      orderedValues: [1],
      keyValues: [1],
      sortFingerprint: 'a:asc',
    };
    const _cursorValue: import('../../src/index.ts').CursorValue = new Date(
      '2026-08-31T00:00:00.000Z',
    );
    const _isolation: import('../../src/index.ts').TransactionOptions = {
      isolation: 'serializable',
    };
    expect(typeof common.encodeCursor).toBe('function');
    expect(typeof common.decodeCursor).toBe('function');
    expect(typeof common.keysetPredicate).toBe('function');
    expect(_entityKey).toBe('id');
    expect(_pageResult.rows).toEqual([]);
    expect(_cursorPayload.orderedValues).toEqual([1]);
    expect(_cursorValue).toBeInstanceOf(Date);
    expect(_isolation.isolation).toBe('serializable');
  });
});

describe('@setu-ts/common barrel — M86 ingress contracts', () => {
  it('exports composeBehaviorChain as a function callable through the barrel', async () => {
    expect(typeof common.composeBehaviorChain).toBe('function');

    let terminalCalls = 0;
    const result = await common.composeBehaviorChain(
      { kind: 'scheduler', name: 'nightly', payload: null },
      [],
      () => {
        terminalCalls += 1;
        return Promise.resolve('ok');
      },
    );

    expect(terminalCalls).toBe(1);
    expect(result).toBe('ok');
  });

  it('exports the ingress contract types (declared against the barrel)', () => {
    // Type-level: these names resolve ONLY if the barrel re-exports them (the
    // M56 defect class — a type-only export is invisible to runtime assertions).
    const kind: IngressKind = 'messaging';
    const envelope: IngressContext = { kind, name: 'orders.created', payload: null };
    const behavior: IIngressBehavior = {
      handle: (_ctx, next) => next(),
    };
    const like: BehaviorLike<IngressContext, void> = behavior;

    expect(kind).toBe('messaging');
    expect(envelope.name).toBe('orders.created');
    expect(envelope.attempt).toBeUndefined();
    expect(like).toBe(behavior);
  });

  it('exports WebSocket upgrade-guard types (declared against the barrel)', () => {
    // Type-level: both names resolve only from the public barrel. A dropped
    // type-only export is invisible to runtime assertions.
    const decision: WebSocketGuardDecision = { status: 401 };
    const guard: WebSocketUpgradeGuard = (context) =>
      context.user === undefined ? decision : true;

    // Driven, not merely named: a guard the barrel's types cannot express
    // would fail to compile, and one that never runs proves only that.
    expect(
      guard({ url: 'http://localhost/ws', path: '/ws', query: {}, headers: new Headers() }),
    ).toEqual(decision);
  });
});

// ---------------------------------------------------------------------------
// M89c — the ctx-free member on IMultiTenancyService
// ---------------------------------------------------------------------------

describe('@setu-ts/common barrel — M89c IMultiTenancyService.getRepositoryFor', () => {
  it('carries the ctx-free member with the committed signature (declared against the barrel)', () => {
    // Type-level: the member resolves through the BARREL's interface with
    // exactly the committed signature — no IRequestContext, id first. This is
    // the one public-surface change M89c makes here, so the pin is the
    // milestone's own "nothing else moved" guard for this interface.
    const service: import('../../src/index.ts').IMultiTenancyService = {
      getCurrentTenant: () => undefined,
      getRepository: () => {
        throw new Error('not exercised');
      },
      getRepositoryFor: <Entity, Id = string>(
        _tenantId: string,
        _entity: string,
      ): import('../../src/index.ts').ITenantRepository<Entity, Id> => ({
        findAll: () => Promise.resolve([] as readonly Entity[]),
        findById: () => Promise.resolve(null),
        find: () => Promise.resolve([] as readonly Entity[]),
        create: (data) => Promise.resolve(data as unknown as Entity),
        update: () => Promise.resolve(null),
        delete: () => Promise.resolve(false),
      }),
      lookupTenant: (id) => Promise.resolve({ present: true, value: { id } }),
      prefixCacheKey: (tenantId, key) => `${tenantId}:${key}`,
    };

    const repo: import('../../src/index.ts').ITenantRepository<{ id: string }> =
      service.getRepositoryFor('acme', 'Widget');
    expect(typeof repo.findAll).toBe('function');
    expect(service.prefixCacheKey('acme', 'k')).toBe('acme:k');
  });
});

// ---------------------------------------------------------------------------
// M127 — the tenant registry port and IMultiTenancyService.lookupTenant
// ---------------------------------------------------------------------------

describe('@setu-ts/common barrel — M127 ITenantRegistry', () => {
  it('a structural ITenantRegistry compiles against the barrel and answers some/none', async () => {
    const { none, some } = await import('../../src/index.ts');
    const registry: import('../../src/index.ts').ITenantRegistry = {
      lookup: (id) => Promise.resolve(id === 'acme' ? some({ id, name: 'Acme' }) : none()),
    };
    const hit = await registry.lookup('acme');
    expect(hit.present).toBe(true);
    expect(hit.present && hit.value).toEqual({ id: 'acme', name: 'Acme' });
    expect((await registry.lookup('initech')).present).toBe(false);
  });

  it('IMultiTenancyService carries lookupTenant with the committed signature', async () => {
    const { none } = await import('../../src/index.ts');
    const lookupTenant: import('../../src/index.ts').IMultiTenancyService['lookupTenant'] = () =>
      Promise.resolve(none());
    expect((await lookupTenant('x')).present).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// M87 — isPromiseLike
// ---------------------------------------------------------------------------

describe('@setu-ts/common barrel — M87 request-path predicate', () => {
  it('exports isPromiseLike, which two packages read on the request path', () => {
    // Pinned against the BARREL, not the concrete module: dropping the
    // re-export leaves every other test in the repo green, because kernel and
    // runtime import it by name from here (the M56 defect class).
    expect(typeof common.isPromiseLike).toBe('function');
  });

  it('answers by duck-typing rather than instanceof', () => {
    const foreign = { then: () => {} } as unknown as Promise<never>;
    expect(common.isPromiseLike(foreign)).toBe(true);
    expect(foreign instanceof Promise).toBe(false);

    expect(common.isPromiseLike(Promise.resolve(1))).toBe(true);
    expect(common.isPromiseLike(undefined)).toBe(false);
    expect(common.isPromiseLike(null)).toBe(false);
    expect(common.isPromiseLike(42)).toBe(false);
    expect(common.isPromiseLike({ then: 'not callable' })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// M90a — the shared path-exclusion matcher
// ---------------------------------------------------------------------------

describe('@setu-ts/common barrel — M90a path matcher', () => {
  it('exports createPathMatcher, which four middlewares read from here', () => {
    // Pinned against the BARREL, not `../../src/path-matcher.ts`: dropping the
    // re-export leaves the matcher's own unit tests green, because they import
    // the concrete module, while `auth-plugin`, `multi-tenancy-plugin`,
    // `logger-plugin` and `metrics-plugin` all resolve it by name from here
    // (the M56 defect class).
    expect(typeof common.createPathMatcher).toBe('function');
  });

  it('exports the PathPattern type the three widened options are declared with', () => {
    // A type-only export cannot be probed at runtime, so it is asserted at
    // COMPILE time — an annotation declared against the barrel. Dropping
    // `export type { PathPattern }` fails `deno check` here.
    const patterns: readonly common.PathPattern[] = ['/live', /^\/_ops\//];
    const isExcluded = common.createPathMatcher(patterns);
    expect(isExcluded('/live')).toBe(true);
    expect(isExcluded('/_ops/x')).toBe(true);
    expect(isExcluded('/orders')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// M90f — the shared JSON-body parse and its 400-branded error
// ---------------------------------------------------------------------------

describe('@setu-ts/common barrel — M90f malformed body', () => {
  it('exports parseJsonBody, which runtime, kernel and testing each import', () => {
    // Pinned against the BARREL: all three `IRequest.json()` producers
    // resolve it by name from here (the M56 defect class).
    expect(typeof common.parseJsonBody).toBe('function');
    expect(common.parseJsonBody('{"a":1}')).toEqual({ a: 1 });
    expect(() => common.parseJsonBody('{nope')).toThrow(common.MalformedRequestBodyError);
  });

  it('exports MalformedRequestBodyError, branded 400 at construction', () => {
    const error = new common.MalformedRequestBodyError(new SyntaxError('at position 0'));
    expect(error.name).toBe('MalformedRequestBodyError');
    expect(common.httpStatusHintOf(error)?.status).toBe(400);
    expect(common.httpStatusHintOf(error)?.title).toBe('Bad Request');
  });
});

// ---------------------------------------------------------------------------
// The portable duplicate-key error
// ---------------------------------------------------------------------------

describe('@setu-ts/common barrel — duplicate key', () => {
  it('exports DuplicateKeyError, branded 409 with a fixed detail and the driver error as cause', () => {
    const driver = Object.assign(new Error('Key (email)=(ada@example.com) already exists.'), {
      code: '23505',
    });
    const error = new common.DuplicateKeyError('diagnostic', { entity: 'User', cause: driver });
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('DuplicateKeyError');
    expect(error.entity).toBe('User');
    expect(error.cause).toBe(driver);
    expect(common.httpStatusHintOf(error)).toEqual({
      status: 409,
      title: 'Conflict',
      detail:
        'A record with the same unique key already exists. The conflicting write was rejected.',
      problem: { type: 'https://setu-ts.dev/errors/duplicate-key', title: 'Duplicate Key' },
    });
    // The served detail never quotes the driver's text, which carries the value.
    expect(common.httpStatusHintOf(error)?.detail).not.toContain('ada@example.com');
  });

  it('omits entity and cause when the producer supplies neither', () => {
    const error = new common.DuplicateKeyError('diagnostic');
    expect(error.entity).toBeUndefined();
    expect('cause' in error).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// M113d — the portable optional-dependency error
// ---------------------------------------------------------------------------

describe('@setu-ts/common barrel — optional dependency unavailable', () => {
  it('exports OptionalDependencyUnavailableError, naming the dependency and the cause', () => {
    const cause = new Error('No such module "ioredis"');
    const error = new common.OptionalDependencyUnavailableError('ioredis', { cause });
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('OptionalDependencyUnavailableError');
    expect(error.dependency).toBe('ioredis');
    expect(error.cause).toBe(cause);
    expect(error.message).toContain("'ioredis'");
    // A startup/configuration fault, not a request failure: no status hint.
    expect(common.httpStatusHintOf(error)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// M92 — the view rendering contract
// ---------------------------------------------------------------------------

describe('@setu-ts/common barrel — M92 view contract', () => {
  it('exposes CAPABILITIES.VIEW, resolved by the view plugin and the decorator plugin', () => {
    expect(common.CAPABILITIES.VIEW).toBe('view');
  });

  it('exports the IViewEngine type (declared against the barrel)', () => {
    // A type-only export cannot be probed at runtime, so it is asserted at
    // COMPILE time — an annotation declared against the barrel. Dropping
    // `export type { IViewEngine }` fails `deno check` here while every
    // runtime assertion in this file stays green (the M56 defect class).
    const engine: common.IViewEngine = {
      render: (component, props) => String(component(props)),
    };
    expect(engine.render(() => '<p>x</p>', undefined)).toBe('<p>x</p>');
  });

  it('exports the Component type (declared against the barrel)', () => {
    const component: common.Component<{ readonly id: number }> = (props) =>
      `<span>${props.id}</span>`;
    expect(component({ id: 7 })).toBe('<span>7</span>');
  });
});

// ---------------------------------------------------------------------------
// M100c — the signed-in principal contract
// ---------------------------------------------------------------------------

// Compile-time pins: a type-only export is invisible to every runtime
// assertion, so the contract is declared against the barrel. Dropping the
// re-export, renaming a member, or changing a signature fails `deno check`
// here (the M56 defect class).
const authMethodUnionPinned: Equals<common.AuthMethod, 'pwd' | 'otp' | 'pop' | 'fed'> = true;
const signInOutcomePinned: Equals<
  common.SignInOutcome,
  { readonly status: 'signed-in' } | { readonly status: 'second-factor-required' }
> = true;

describe('@setu-ts/common barrel — M100c auth-session contract', () => {
  it('exposes CAPABILITIES.AUTH_SESSION, and the value passes the token grammar', () => {
    expect(common.CAPABILITIES.AUTH_SESSION).toBe('auth-session');
    // The grammar is the committed rule for a token; a value that only LOOKS
    // kebab-case (a colon, an underscore) must not reach the registry.
    expect(common.createCapabilityToken(common.CAPABILITIES.AUTH_SESSION)).toBe('auth-session');
  });

  it('exports IAuthSessionService with the committed surface (declared against the barrel)', () => {
    const service: common.IAuthSessionService = {
      signIn: (_ctx, _principal, options) => {
        // `methods` is the only record of how the session authenticated, so it
        // must be a readable parameter of the committed type.
        expect(options.methods).toEqual(['fed']);
        return Promise.resolve({ status: 'signed-in' });
      },
      current: (_ctx) => null,
      pending: (_ctx) => null,
      signOut: (_ctx) => {},
    };
    expect(service.current({} as never)).toBeNull();
    expect(service.pending({} as never)).toBeNull();
  });

  it('exports SignInOptions with the methods list (declared against the barrel)', () => {
    const options: common.SignInOptions = { methods: ['pwd', 'otp'] };
    expect(options.methods).toEqual(['pwd', 'otp']);
  });

  it('pins AuthMethod and SignInOutcome shapes (compile-time)', () => {
    expect(authMethodUnionPinned).toBe(true);
    expect(signInOutcomePinned).toBe(true);
  });
});

describe('@setu-ts/common barrel — M101c identity composition', () => {
  it('exports the session tenant-binding key and the pure compare helper', () => {
    expect(common.SESSION_TENANT_BINDING_KEY).toBe('__setu_tenant');
    expect(typeof common.tenantBindingMismatch).toBe('function');
  });

  it("exports SESSION_STATE_KEY byte-identical to the session plugin's", () => {
    expect(common.SESSION_STATE_KEY).toBe('session-plugin:session');
  });

  it('exports SESSION_TENANT_BINDING_STATE_KEY following the state-key convention', () => {
    expect(common.SESSION_TENANT_BINDING_STATE_KEY).toBe('session-plugin:tenant-binding');
  });

  it('tenantBindingMismatch is inert for an unbound session or a tenant-less request', () => {
    // A minimal ISession double: the helper only calls `get`.
    const session: common.ISession = {
      id: 's1',
      isNew: false,
      get: <T = unknown>(key: string): T | undefined =>
        (key === common.SESSION_TENANT_BINDING_KEY ? 'a' : undefined) as unknown as T | undefined,
      set: () => {},
      has: () => false,
      delete: () => false,
      clear: () => {},
      regenerate: () => {},
      destroy: () => {},
      toJSON: () => ({}),
    };
    expect(common.tenantBindingMismatch(session, 'a')).toBe(false);
    expect(common.tenantBindingMismatch(session, 'b')).toBe(true);
    expect(common.tenantBindingMismatch(session, undefined)).toBe(false);
  });

  it('exports the promoted tenancy ports (declared against the barrel)', async () => {
    // Compile-time: the two ports resolve from the barrel. A fixture assigned
    // against them proves the re-export carries the full member set.
    const strategy: common.ITenantIsolationStrategy = {
      kind: 'column',
      getTenantColumn: () => 'tenant_id',
    };
    const store: common.ITenantDataStore = {
      useIsolation: (s: common.ITenantIsolationStrategy) => {
        expect(s.kind).toBe(strategy.kind);
      },
      // eslint-disable-next-line require-await
      findAll: async () => [],
      // eslint-disable-next-line require-await
      findById: async () => null,
      // eslint-disable-next-line require-await
      find: async () => [],
      // eslint-disable-next-line require-await
      create: async <E>(): Promise<E> => ({}) as unknown as E,
      // eslint-disable-next-line require-await
      update: async () => null,
      // eslint-disable-next-line require-await
      delete: async () => false,
    };
    await expect(store.findAll('a', 'User')).resolves.toEqual([]);
  });
});

describe('@setu-ts/common barrel — bounded backend call (M101a)', () => {
  it('exports withDeadline and deadlineRangeError as functions', () => {
    expect(typeof common.withDeadline).toBe('function');
    expect(typeof common.deadlineRangeError).toBe('function');
  });

  it('exports the DeadlineOptions type (declared against the barrel)', async () => {
    const options: common.DeadlineOptions = {
      timeoutMs: 0,
      onTimeout: () => new Error('never'),
    };

    await expect(common.withDeadline(() => Promise.resolve(7), options)).resolves.toBe(7);
  });
});

// ---------------------------------------------------------------------------
// M103 — the localization contract
// ---------------------------------------------------------------------------

describe('@setu-ts/common barrel — M103 localization contract', () => {
  it('exposes CAPABILITIES.LOCALIZATION, resolved through the localization plugin', () => {
    expect(common.CAPABILITIES.LOCALIZATION).toBe('localization');
  });

  it('exports replaceLocale beside the other two replacers', () => {
    expect(typeof common.replaceLocale).toBe('function');
  });

  it('exports the four localization types (declared against the barrel)', () => {
    // Type-only exports are asserted at COMPILE time (the M56 class).
    const plural: common.PluralForms = { one: '{count} item', other: '{count} items' };
    const message: common.LocalizationMessage = plural;
    const catalogue: common.MessageCatalogue = { items: message, title: 'Cart' };
    const localizer: common.ILocalizer = {
      locale: 'en',
      locales: ['en'],
      t: (key) => String(catalogue[key]),
      forLocale: () => localizer,
    };
    expect(localizer.t('title')).toBe('Cart');
    expect(localizer.forLocale('en')).toBe(localizer);
  });
});

// ---------------------------------------------------------------------------
// M107 — the transactional outbox port and SpanOptions.root
// ---------------------------------------------------------------------------

describe('@setu-ts/common barrel — M107 outbox port', () => {
  it('exposes CAPABILITIES.OUTBOX and OUTBOX_RECORD_KIND', () => {
    expect(common.CAPABILITIES.OUTBOX).toBe('outbox');
    expect(common.OUTBOX_RECORD_KIND).toBe('setu-outbox');
  });

  it('exports the outbox types (declared against the barrel)', async () => {
    // Type-only exports are asserted at COMPILE time (the M56 class): every
    // declaration below names its type through the barrel namespace.
    const status: common.OutboxStatus = 'pending';
    const record: common.OutboxRecord = {
      id: 'e1',
      kind: common.OUTBOX_RECORD_KIND,
      topic: 'orders.created.v1',
      envelope: '{}',
      options: '{"deduplicationId":"e1"}',
      position: '000000000000001e1',
      createdAt: 1,
      status,
      attempts: 0,
      availableAt: 1,
      claimVersion: 0,
      leaseUntil: 0,
    };
    const key: common.OutboxKey = { orderingKey: 'order-1' };
    const applied: common.OutboxTransition = { outcome: 'applied' };
    const stats: common.OutboxStoreStats = { pending: 1, failed: 0, oldestPendingCreatedAt: 1 };
    const written: Readonly<Record<string, unknown>>[] = [];
    const scope: common.IOutboxWriteScope = {
      getRepository: () => ({
        create: (data) => {
          written.push(data);
          return Promise.resolve(data);
        },
      }),
    };
    const store: common.IOutboxStore = {
      append: async (s, r) => {
        await s.getRepository('Outbox').create({ ...r });
      },
      scanPending: () => Promise.resolve([record]),
      failedKeys: () => Promise.resolve([key]),
      claim: () => Promise.resolve(applied),
      markInvalid: () => Promise.resolve(applied),
      markSent: () => Promise.resolve(applied),
      markFailure: () => Promise.resolve(applied),
      release: () => Promise.resolve({ outcome: 'not-failed', status: 'sent' }),
      stats: () => Promise.resolve(stats),
      purge: () => Promise.resolve(0),
      verify: () => Promise.resolve(),
    };

    await store.append(scope, record);
    expect(written).toEqual([record]);
    await expect(store.scanPending(undefined, 1)).resolves.toEqual([record]);
    await expect(store.failedKeys(1)).resolves.toEqual([key]);
    await expect(store.stats()).resolves.toEqual(stats);
  });

  it('exports SpanOptions with the optional root member', () => {
    const options: common.SpanOptions = { kind: 'internal', root: true };
    expect(options.root).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// M109a — the idempotency port, service contract and option types
// ---------------------------------------------------------------------------

describe('@setu-ts/common barrel — M109a idempotency contract', () => {
  it('exposes CAPABILITIES.IDEMPOTENCY, resolved by the idempotency plugin and the decorator plugin', () => {
    expect(common.CAPABILITIES.IDEMPOTENCY).toBe('idempotency');
  });

  it('exports the idempotency port and option types (declared against the barrel)', () => {
    // Type-only exports are asserted at COMPILE time (the M56 class): dropping
    // any re-export stops this file compiling. The `IngressContext.consumer`
    // member is pinned in `ingress-contract.test.ts`.
    const store: common.IIdempotencyStore = {
      name: 'stub',
      connect: () => Promise.resolve(),
      claim: () => Promise.resolve({ outcome: 'claimed', takeover: false }),
      complete: () => Promise.resolve('settled'),
      release: () => Promise.resolve('lost'),
    };
    const route: common.IdempotentRouteOptions = { response: 'status' };
    const ingress: common.IdempotentIngressOptions = { jobNames: ['email.send'] };
    const claim: common.IdempotencyClaimRequest = {
      key: 'a'.repeat(64),
      scope: 'b'.repeat(64),
      fingerprint: 'c'.repeat(64),
      token: 't',
      leaseMs: 1_000,
      ttlMs: 2_000,
    };

    expect(store.name).toBe('stub');
    expect(route.response).toBe('status');
    expect(ingress.jobNames).toEqual(['email.send']);
    expect(claim.leaseMs).toBeLessThanOrEqual(claim.ttlMs);
  });
});

// ---------------------------------------------------------------------------
// M108 — the consumer inbox port
// ---------------------------------------------------------------------------

describe('@setu-ts/common barrel — M108 inbox port', () => {
  it('exposes CAPABILITIES.INBOX and INBOX_RECORD_KIND', () => {
    expect(common.CAPABILITIES.INBOX).toBe('inbox');
    expect(common.INBOX_RECORD_KIND).toBe('setu-inbox');
  });

  it('exports the inbox types (declared against the barrel)', () => {
    // Type-only exports are asserted at COMPILE time (the M56 class).
    const status: common.InboxStatus = 'parked';
    const ids: common.InboxIds = { marker: 'm', attempts: 'm.attempts' };
    const update: common.InboxFailureUpdate = {
      consumer: 'c',
      topic: 't.v1',
      lastError: 'boom',
      now: 1,
    };
    const stats: common.InboxStoreStats = { parked: 0 };
    const record: common.InboxRecord = {
      id: ids.marker,
      kind: common.INBOX_RECORD_KIND,
      consumer: update.consumer,
      topic: update.topic,
      status,
      attempts: 1,
      updatedAt: update.now,
    };
    const outcome: common.InboxReleaseOutcome = { outcome: 'applied', record };
    const store: Pick<common.IInboxStore, 'stats'> = { stats: () => Promise.resolve(stats) };
    expect(outcome.outcome).toBe('applied');
    expect(typeof store.stats).toBe('function');
  });
});

describe('@setu-ts/common barrel — authorization policies (M110a)', () => {
  it('exports authorizationFailureInit beside respondWithAuthorizationFailure', () => {
    expect(typeof common.authorizationFailureInit).toBe('function');
    expect(typeof common.respondWithAuthorizationFailure).toBe('function');
    expect(common.authorizationFailureInit('insufficient-privileges').status).toBe(403);
  });

  it('exports the policy contract types', () => {
    // Compile-time: each type must be importable from the barrel.
    const info: common.PolicyAbilityInfo = { anonymous: false };
    const ability: common.PolicyAbility<never> = () => true;
    const check: common.PolicyCheck<never> = () => true;
    const anonymous: common.AnonymousPolicyCheck<never> = () => false;
    const ref: common.PolicyRef<'read', never> = 'post';
    const policy: common.PolicyDefinition = { name: 'post', abilities: { read: ability } };
    const service: Pick<common.IAuthorizationPolicyService, 'describe'> = {
      describe: () => info,
    };
    expect([typeof check, typeof anonymous, ref, policy.name]).toEqual([
      'function',
      'function',
      'post',
      'post',
    ]);
    expect(service.describe('post', 'read')).toEqual({ anonymous: false });
  });
});

describe('scoped RBAC exports (M110b)', () => {
  it('exports the reserved policy name, the encoders and the scope sources', () => {
    expect(common.SCOPED_RBAC_POLICY).toBe('scoped-rbac');
    expect(common.MAX_SCOPE_ID_LENGTH).toBe(256);
    expect(common.scopedPermissionAbility('p')).toBe('perm:p');
    expect(common.scopedRoleAbility('r')).toBe('role:r');
    expect(common.isScopeType('tenant')).toBe(true);
    expect(typeof common.scopeFromTenant).toBe('function');
    expect(typeof common.scopeFromParam).toBe('function');
  });

  it('exports the model types', () => {
    const scope: import('../../src/index.ts').ScopeRef = { type: 'tenant', id: 't' };
    const grant: import('../../src/index.ts').ScopedGrant = { role: 'r', scope };
    const query: import('../../src/index.ts').GrantQuery = { kind: 'chain', scopes: [scope] };
    const target: import('../../src/index.ts').ScopedRbacTarget = { scope: null };
    const source: import('../../src/index.ts').ScopeSource = scope;
    const definition: import('../../src/index.ts').ScopedRoleDefinition = {
      scope,
      role: 'r',
      permissions: [],
    };
    const grants: import('../../src/index.ts').IGrantSource = {
      name: 'g',
      grantsFor: () => Promise.resolve([grant]),
    };
    const roles: import('../../src/index.ts').IScopedRoleSource = {
      name: 'r',
      rolesFor: () => Promise.resolve([definition]),
    };
    expect([query.kind, target.scope, source, grants.name, roles.name]).toEqual([
      'chain',
      null,
      scope,
      'g',
      'r',
    ]);
  });
});

it('exports the request-bound service helpers (M130)', () => {
  const token: common.ServiceToken<{ n: number }> = common.serviceToken('module.n');
  const entry: common.RequestBoundService<{ n: number }> = common.requestService(() => ({ n: 1 }));
  expect(token).toBe('module.n');
  expect(typeof entry.create).toBe('function');
  expect(typeof common.resolveRequestService).toBe('function');
  expect(new common.RequestServiceUnavailableError('module.n').token).toBe('module.n');
});

it('exports connection fault classification', () => {
  expect(common.isConnectionFault({ code: 'ECONNREFUSED' })).toBe(true);
  expect(typeof common.isConnectionFaultCode).toBe('function');
  expect(common.isConnectionFaultCode('ECONNREFUSED')).toBe(true);
  expect(common).not.toHaveProperty('CONNECTION_FAULT_CODES');
});

it('exports the breaker window from the barrel and the subpath as the same functions', async () => {
  const subpath = await import('@setu-ts/common/breaker-window');
  expect(typeof common.createBreakerWindow).toBe('function');
  expect(common.createBreakerWindow).toBe(subpath.createBreakerWindow);
  expect(common.breakerPolicyRangeError).toBe(subpath.breakerPolicyRangeError);
  const rate: common.CircuitBreakerRatePolicy = {
    failureRateThreshold: 50,
    minimumCalls: 2,
    timeout: 1000,
    resetTimeout: 500,
  };
  const count: common.CircuitBreakerCountPolicy = { threshold: 1, timeout: 1000, resetTimeout: 0 };
  const window: common.IBreakerWindow = common.createBreakerWindow(rate, () => 0);
  expect(window.failures).toBe(0);
  expect(common.createBreakerWindow(count, () => 0).recordFailure()).toBe(true);
});

it('keeps the body-stream helpers on their subpath', async () => {
  const subpath = await import('@setu-ts/common/body-stream');
  const helpers = [
    'asBodyReadFailure',
    'assertBodyChunk',
    'bodyTakenError',
    'boundedBodyStream',
    'isInProcessFormData',
  ];
  expect(Object.keys(subpath).sort()).toEqual(helpers);
  for (const helper of helpers) expect(common).not.toHaveProperty(helper);
});

it('serves the retry-delay schedule from the subpath and keeps fullJitterDelay on the barrel', async () => {
  const subpath = await import('@setu-ts/common/retry-delay');
  expect(Object.keys(subpath).sort()).toEqual(['retryDelayFor']);
  expect(typeof common.fullJitterDelay).toBe('function');
  // The subpath is dependency-free, so it computes the schedule on its own.
  expect(subpath.retryDelayFor({ delay: 100, backoff: 'fixed', jitter: 'none' }, 1)).toBe(100);
});

it('exports the cron presets and the cron options type consumed by IScheduler.cron', () => {
  const options: common.CronScheduleOptions<number> = { timeZone: 'Europe/Berlin', data: 1 };
  expect(options.timeZone).toBe('Europe/Berlin');
  expect(common.CRON_PRESETS.EVERY_DAY_AT_3AM).toBe('0 3 * * *');
});

// ---------------------------------------------------------------------------
// The subscription seam served under
// `CAPABILITIES.DATA_CHANGES`
// ---------------------------------------------------------------------------

describe('@setu-ts/common barrel — data-change hooks', () => {
  it('exposes CAPABILITIES.DATA_CHANGES in kebab-case', () => {
    expect(common.CAPABILITIES.DATA_CHANGES).toBe('data-changes');
  });

  it('exports the data-change types (declared against the barrel)', () => {
    // Type-only exports are asserted at COMPILE time (the M56 class): dropping
    // any re-export stops this file compiling.
    const scope: common.IOutboxWriteScope = {
      getRepository: () => ({ create: (): Promise<unknown> => Promise.resolve({}) }),
    };
    const event: common.DataChangeEvent = {
      entity: 'User',
      operation: 'create',
      id: 'u1',
      after: { id: 'u1' },
      scope,
    };
    const subscription: common.DataChangeSubscription = { entities: ['User'], before: true };
    const source: common.IDataChangeSource = {
      subscribe: () => () => {},
    };
    expect(event.entity).toBe('User');
    expect(subscription.before).toBe(true);
    expect(typeof source.subscribe).toBe('function');
  });

  it('exposes CAPABILITIES.TRANSACTION_SCOPE in kebab-case', () => {
    expect(common.CAPABILITIES.TRANSACTION_SCOPE).toBe('transaction-scope');
  });

  it('exports the transaction-scope type (declared against the barrel)', () => {
    // Type-only exports are asserted at COMPILE time (the M56 class): dropping
    // the re-export stops this file compiling.
    const scope: common.ITransactionScope = {
      onSettled: (callback: (committed: boolean) => void): boolean => {
        callback(true);
        return true;
      },
      isOpen: (): boolean => true,
    };
    let seen: boolean | undefined;
    expect(
      scope.onSettled((committed): void => {
        seen = committed;
      }),
    ).toBe(true);
    expect(seen).toBe(true);
    // IsOpen reports the open state without registering.
    expect(scope.isOpen()).toBe(true);
    // The `false` arm: nothing open, nothing registered.
    const quiet: common.ITransactionScope = {
      onSettled: (): boolean => false,
      isOpen: (): boolean => false,
    };
    expect(quiet.onSettled((): void => {})).toBe(false);
    expect(quiet.isOpen()).toBe(false);
  });
});

it('exports exactly the realtime event symbols the protocol shares', async () => {
  // Imported from the barrel, not by relative path: this is the public surface
  // assertion. The envelope types travel as types only — using them here is
  // the compile-time half of the check.
  const event: common.RealtimeEvent = { event: 'chat.send', id: 'r1' };
  const parsed: common.ParsedEventFrame = common.parseEventFrame('{"event":"chat.send"}');
  expect(event.id).toBe('r1');
  expect(parsed.kind).toBe('event');

  // The RUNTIME realtime surface, exactly. Types never appear on a namespace,
  // so the value exports of `realtime-events` are the whole list: the module
  // must export exactly these and the barrel must carry all of them, and none
  // of the reply writers the module once exported may return under its own
  // name.
  const realtime = Object.keys(await import('../../src/realtime-events.ts')).sort();
  expect(realtime).toEqual(['NO_ACKNOWLEDGEMENT', 'parseEventFrame', 'sendEvent']);
  const onBarrel = Object.keys(common)
    .filter((name) => realtime.includes(name))
    .sort();
  expect(onBarrel).toEqual(realtime);
  expect('sendAck' in common).toBe(false);
  expect('sendAckError' in common).toBe(false);
  expect('REALTIME_EVENT_ID_MAX_LENGTH' in common).toBe(false);
});

it('serves the option and callback checks from the subpath and barrel', async () => {
  const subpath = await import('@setu-ts/common/checks');
  const barrel = await import('../../src/index.ts');
  expect(subpath.optionChecks).toBe(barrel.optionChecks);
  expect(subpath.callbackAnswers).toBe(barrel.callbackAnswers);
  expect(subpath.describeValueKind).toBe(barrel.describeValueKind);
  expect(subpath.observeCallback).toBe(barrel.observeCallback);
  expect(subpath.optionChecks('demo').required.boolean('enabled', false)).toBe(false);
});

it('exports the address normalizer and the IPv6 expansion the plugins import by name', () => {
  // Pinned against the BARREL: `http-security-plugin` publishes and compares addresses through
  // these two, and `auth-plugin` masks a client's network with them (the M56 defect class).
  expect(typeof common.normalizeIp).toBe('function');
  expect(typeof common.ipv6ToBigInt).toBe('function');
  expect(common.normalizeIp('::FFFF:C633:6407')).toBe('198.51.100.7');
  expect(common.ipv6ToBigInt(common.normalizeIp('2001:DB8::1'))).toBe(
    0x20010db8000000000000000000000001n,
  );
  // The pieces the two functions keep private stay private.
  expect('parseIpv6Groups' in common).toBe(false);
  expect('IPV6_CHARS' in common).toBe(false);
});

it('keeps the response-cache rules on their subpath', async () => {
  const subpath = await import('@setu-ts/common/response-cache');
  const names = Object.keys(subpath).sort();
  expect(names).toEqual([
    'SINGLE_RESPONSE_HEADERS',
    'ageSeconds',
    'assessStorable',
    'checkCacheKey',
    'freshnessSeconds',
    'headerDifference',
    'initialAgeSeconds',
    'isResponseCacheKey',
    'judgeResponse',
    'mergeStoredHeaders',
    'requestCredential',
    'responseCacheKey',
    'responseCacheRules',
    'servableTo',
    'variantKey',
    'varyNames',
    'varyValues',
  ]);
  const common = await import('../../src/index.ts');
  for (const name of names) expect(name in common).toBe(false);
});

it('exports the address normalizer and the IPv6 expansion the plugins import by name', () => {
  // Pinned against the BARREL: `http-security-plugin` publishes and compares addresses through
  // these two, and `auth-plugin` masks a client's network with them (the M56 defect class).
  expect(typeof common.normalizeIp).toBe('function');
  expect(typeof common.ipv6ToBigInt).toBe('function');
  expect(common.normalizeIp('::FFFF:C633:6407')).toBe('198.51.100.7');
  expect(common.ipv6ToBigInt(common.normalizeIp('2001:DB8::1'))).toBe(
    0x20010db8000000000000000000000001n,
  );
  // The pieces the two functions keep private stay private.
  expect('parseIpv6Groups' in common).toBe(false);
  expect('IPV6_CHARS' in common).toBe(false);
});
