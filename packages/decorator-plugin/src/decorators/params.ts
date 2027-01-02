/**
 * Positional parameter binding for standard-decorator handlers.
 *
 * The TC39 decorator proposal has **no parameter position** — a parameter
 * decorator is a parse error, not a type error, once the legacy
 * `experimentalDecorators` compiler option is gone. Parameter injection is
 * therefore declared at the method level instead: {@linkcode Params} takes one
 * source per handler argument, in argument order.
 *
 * The sources are plain descriptors, not decorators. They carry the same
 * {@linkcode ParameterMetadata} the legacy parameter decorators stored, so
 * {@linkcode resolveParameters} and every downstream consumer are unchanged.
 *
 * Unlike the legacy form, the declaration is **type-checked against the handler
 * signature**: a source whose value type disagrees with the parameter it binds
 * is a compile error.
 *
 * @example
 * ```typescript
 * @Controller('/widgets')
 * class WidgetController {
 *   @Get('/:id')
 *   @Params(Param('id'), Query('page'))
 *   show(id: string, page?: string) { … }
 * }
 * ```
 * @module
 */
import '../metadata/symbol-metadata.ts';

import { optionChecks } from '@setu-ts/common';
import type { ContainerToken, IRequestContext } from '@setu-ts/common';

import { defer } from '../metadata/pending.ts';
import { requireDecoratorMetadata } from '../metadata/symbol-metadata.ts';
import type { ParameterMetadata } from '../metadata/metadata-store.ts';
import { CONTEXT_PARAMETER_METADATA } from './security.ts';

const checks = optionChecks('decorator-plugin');

/**
 * A declaration of where one handler argument comes from.
 *
 * `T` is the value the source resolves to; it is carried in a phantom optional
 * property so {@linkcode Params} can check each source against the handler
 * parameter it binds. The property is never read and never written at runtime.
 *
 * @since 0.2.0
 */
export interface ParamSource<T = unknown> {
  /** The metadata this source contributes, less its positional index. */
  readonly descriptor: Omit<ParameterMetadata, 'index'>;
  /** Phantom carrier for the resolved value type. Never present at runtime. */
  readonly __value?: T;
}

/**
 * Maps a tuple of sources onto the handler parameter tuple they bind.
 *
 * @since 0.2.0
 */
export type SourceValues<S extends readonly ParamSource<unknown>[]> = {
  [K in keyof S]: S[K] extends ParamSource<infer T> ? T : never;
};

/** What a parameter has to accept: an undeclared (`unknown`) source fits any type. */
type RequiredValues<S extends readonly ParamSource<unknown>[]> = {
  [K in keyof S]: S[K] extends ParamSource<infer T> ? (unknown extends T ? never : T) : never;
};

/**
 * `unknown` when the method takes as many arguments as sources are declared,
 * and otherwise a type no context has, so the decorator does not compile.
 */
type TakesEverySource<
  S extends readonly ParamSource<unknown>[],
  A extends readonly unknown[],
> = S['length'] extends Required<A>['length']
  ? unknown
  : { readonly 'name one source for every parameter': never };

/** Builds a source descriptor, omitting absent optional fields. */
function source<T>(descriptor: Omit<ParameterMetadata, 'index'>): ParamSource<T> {
  return { descriptor };
}

/**
 * Binds handler arguments to request sources, positionally.
 *
 * Each source is stored as {@linkcode ParameterMetadata} whose `index` is the
 * source's position in this call.
 *
 * The list is checked against the handler's own signature, so it must name
 * EVERY parameter — one source per argument, in argument order. A shorter or
 * longer list is a compile error rather than the silently-`undefined` argument
 * the legacy parameter decorators produced. Each parameter must accept every
 * value of its source: `Header('x')` can be `undefined`, so its parameter is
 * `string | undefined` or optional. A handler that genuinely wants nothing
 * bound simply carries no `@Params`.
 *
 * @param sources - One source per handler argument, in argument order
 * @returns A method decorator
 * @example
 * ```typescript
 * @Post('/')
 * @Params(Body<CreateWidget>(), CurrentUser<User>())
 * create(input: CreateWidget, user: User) { … }
 * ```
 * @since 0.2.0
 */
export function Params<const S extends readonly ParamSource<unknown>[]>(
  ...sources: S
): <F extends (...args: RequiredValues<S>) => unknown>(
  value: F,
  context: ClassMethodDecoratorContext & TakesEverySource<S, Parameters<F>>,
) => F {
  return <F extends (...args: RequiredValues<S>) => unknown>(
    value: F,
    context: ClassMethodDecoratorContext & TakesEverySource<S, Parameters<F>>,
  ): F => {
    const handler = String(context.name);
    // With no sources nothing else records the decorator, and an override must
    // still drop the parameters it would inherit.
    defer(requireDecoratorMetadata(context), (store, target) => {
      store.mutateMethod(target, handler, (meta) => {
        meta.paramsDeclared = true;
      });
    });
    sources.forEach((src, index) => {
      defer(requireDecoratorMetadata(context), (store, target) => {
        store.storeParam(target, handler, { ...src.descriptor, index });
      });
    });
    return value;
  };
}

/**
 * Binds the parsed JSON request body.
 *
 * Resolves to the validated body when validation middleware wrote one for this
 * request, and to the raw parsed body otherwise — so `T` is the caller's
 * declaration of what the handler expects, not a guarantee from this package.
 *
 * @returns A body source
 * @since 0.2.0
 */
export function Body<T = unknown>(): ParamSource<T> {
  return source<T>({ type: 'body' });
}

/**
 * Binds the whole query record.
 *
 * Resolves to the validated query when validation middleware wrote one for
 * this request (an `@ValidateQuery` schema's parsed output, coercions and
 * defaults applied), and to the raw string record otherwise. Pass that output
 * type as `T` on a validated route; like {@linkcode Body}, `T` is the caller's
 * declaration, not a guarantee from this package.
 *
 * @returns A query source resolving to every query parameter
 * @since 0.2.0
 */
export function Query<T = Readonly<Record<string, string | undefined>>>(): ParamSource<T>;
/**
 * Binds one named query parameter, `undefined` when the request does not have
 * it. On a validated route, pass the schema's output type as `T`.
 *
 * @param name - Query parameter name
 * @returns A query source resolving to that parameter's value
 * @since 0.2.0
 */
export function Query<T = string | undefined>(name: string): ParamSource<T>;
export function Query<T>(name?: string): ParamSource<T> {
  checks.text('name', name);
  return source<T>(name === undefined ? { type: 'query' } : { type: 'query', name });
}

/**
 * Binds a path parameter. A name the matched path does not have resolves to
 * `undefined`.
 *
 * @param name - Path parameter name; must match a `:name` route segment
 * @returns A path-parameter source
 * @since 0.2.0
 */
export function Param<T = string>(name: string): ParamSource<T> {
  checks.required.text('name', name);
  return source<T>({ type: 'param', name });
}

/**
 * Binds a request header value.
 *
 * @param name - Header name
 * @returns A header source
 * @since 0.2.0
 */
export function Header(name: string): ParamSource<string | undefined> {
  checks.required.text('name', name);
  return source<string | undefined>({ type: 'header', name });
}

/**
 * Binds a cookie value parsed from the `Cookie` request header.
 *
 * @param name - Cookie name
 * @returns A cookie source
 * @since 0.2.0
 */
export function Cookie(name: string): ParamSource<string | undefined> {
  checks.required.text('name', name);
  return source<string | undefined>({ type: 'cookie', name });
}

/**
 * Binds the authenticated principal (`ctx.request.user`).
 *
 * @returns A principal source
 * @since 0.2.0
 */
export function CurrentUser<T = unknown>(): ParamSource<T> {
  return source<T>({ type: 'custom', customType: 'current-user' });
}

/**
 * Binds the active request context — for a handler that sets its own status
 * code, adds a header, or returns a streaming response.
 *
 * Carries the internal marker that distinguishes this built-in from an
 * application-defined custom source also named `context`.
 *
 * @returns A request-context source
 * @since 0.2.0
 */
export function Ctx(): ParamSource<IRequestContext> {
  return source<IRequestContext>({
    type: 'custom',
    customType: 'context',
    metadata: CONTEXT_PARAMETER_METADATA,
  });
}

/** Internal stable brand shared by duplicated package copies. */
const SERVICE_PARAMETER = Symbol.for('@setu-ts/decorator-plugin/service-parameter');

/**
 * Binds a service from the lazily created request scope.
 *
 * @param token - A string, typed token, or injectable class
 *
 * @returns A request-scoped service source
 * @throws {Error} At resolution when DI or request cleanup is unavailable
 * @example
 * ```typescript
 * @Params(Service(UserService))
 * list(users: UserService) { return users.list(); }
 * ```
 *
 * @since 0.11.0
 */
export function Service<T>(token: ContainerToken<T>): ParamSource<T> {
  return source<T>({
    type: 'custom',
    customType: 'service',
    metadata: { serviceParameter: SERVICE_PARAMETER, token },
  });
}

/**
 * Internal marker reader shared by startup and request resolution.
 * @param metadata - Custom parameter metadata
 * @returns The token for a branded Service descriptor, otherwise undefined
 * @since 0.11.0
 * @internal
 */
export function serviceParameterToken(
  metadata?: Readonly<Record<string, unknown>>,
): ContainerToken | undefined {
  if (metadata?.['serviceParameter'] !== SERVICE_PARAMETER) return undefined;
  return metadata['token'] as ContainerToken;
}

/**
 * Binds a value produced by an application-registered resolver.
 *
 * The resolver is registered under the same `name` with
 * `registerParameterResolver`. Replaces the legacy `createParameterDecorator`,
 * which returned a parameter decorator and has no standard-decorator form.
 *
 * @param name - Custom parameter type name, matching a registered resolver
 * @param metadata - Optional payload handed to the resolver
 * @returns A custom source
 * @example
 * ```typescript
 * registerParameterResolver('tenant', (ctx) => ctx.request.tenant);
 * // …
 * @Params(Custom<Tenant>('tenant'))
 * list(tenant: Tenant) { … }
 * ```
 * @since 0.2.0
 */
export function Custom<T = unknown>(
  name: string,
  metadata?: Readonly<Record<string, unknown>>,
): ParamSource<T> {
  checks.required.text('name', name);
  return source<T>(
    metadata === undefined
      ? { type: 'custom', customType: name }
      : { type: 'custom', customType: name, metadata },
  );
}
