/**
 * Injection decorators — mark services for registration and declare
 * constructor injection tokens.
 *
 * @module
 */
import '../metadata/symbol-metadata.ts';

import { optionChecks } from '@setu-ts/common';
import type { InjectionToken, ServiceScope } from '@setu-ts/common';

import { classDecorator } from '../metadata/context-bridge.ts';
import type { SetuClassDecorator } from '../metadata/context-bridge.ts';

const checks = optionChecks('decorator-plugin');

/** The lifecycle scopes a service can name. */
const SCOPES = ['singleton', 'scoped', 'transient'] as const;

/**
 * Options for {@linkcode Injectable}.
 *
 * @since 0.1.0
 */
export interface InjectableOptions {
  /** Lifecycle scope. A scoped service or policy requires DiPlugin. */
  readonly scope?: ServiceScope;
  /** Token to register the service under. Defaults to the class name. */
  readonly token?: string;
}

/** A `createToken()` token. A class has a `name` too, so its `prototype` is refused. */
type TypedToken = InjectionToken<unknown> & { readonly prototype?: never };

/**
 * A constructor dependency: a string token, a token from `createToken()`, or a token wrapped by
 * {@linkcode Optional}.
 *
 * @since 0.2.0
 */
export type InjectToken = string | TypedToken | OptionalToken;

/**
 * A token marked optional by {@linkcode Optional}.
 *
 * @since 0.2.0
 */
export interface OptionalToken {
  /** The string or typed token to resolve. */
  readonly token: string | InjectionToken<unknown>;
  /** Discriminator marking this dependency as optional. */
  readonly optional: true;
}

/**
 * Marks a class as injectable (eligible for DI container registration). When
 * the `DecoratorPlugin` runs, injectable classes in its `services` list (or
 * discovered) are registered with the DI container when present, or
 * instantiated directly otherwise.
 *
 * @param options - Optional scope and token
 * @returns A class decorator
 * @example
 * ```typescript
 * @Injectable({ scope: 'singleton', token: 'user-service' })
 * class UserService { … }
 * ```
 * @since 0.1.0
 */
export function Injectable(options?: InjectableOptions): SetuClassDecorator {
  checks.object('options', options);
  checks.oneOf('scope', options?.scope, SCOPES);
  checks.text('token', options?.token);
  return classDecorator((store, target) => {
    store.mergeService(target, options ?? {});
  });
}

/**
 * Declares the constructor injection tokens for a class, one per constructor
 * argument in argument order. Name every required argument up to the first
 * default or rest parameter. The `DecoratorPlugin` resolves each token (from
 * the DI container or the service registry) and passes the results to the
 * constructor.
 *
 * A token is always required: TC39 standard decorators carry no parameter type
 * information on any runtime, so `@Inject` must name the token.
 *
 * A token from `createToken()` requires DiPlugin.
 * Wrap a token in {@linkcode Optional} to let the argument receive `undefined`
 * when the token has no provider.
 *
 * @param tokens - One entry per constructor argument, in argument order
 * @returns A class decorator
 * @example
 * ```typescript
 * @Injectable()
 * @Inject(CAPABILITIES.DATABASE, Optional(CAPABILITIES.CACHE))
 * class UserRepository {
 *   constructor(private db: Db, private cache?: ICacheStore) {}
 * }
 * ```
 * @since 0.1.0
 */
export function Inject(...tokens: readonly InjectToken[]): SetuClassDecorator {
  const names: Array<string | InjectionToken<unknown>> = [];
  const optional: number[] = [];
  tokens.forEach((entry, index) => {
    if (typeof entry === 'object' && entry !== null && 'optional' in entry) {
      names.push(checkedToken(`tokens[${index}].token`, entry.token));
      // Only `true` makes a dependency optional; `Optional(token)` sets it.
      if (checks.required.boolean(`tokens[${index}].optional`, entry.optional)) {
        optional.push(index);
      }
    } else {
      names.push(checkedToken(`tokens[${index}]`, entry));
    }
  });
  return classDecorator((store, target) => {
    store.mergeService(target, { inject: names });
    // Replaces rather than accumulates: `mergeService` replaces `inject`, so two
    // stacked `@Inject(...)` decorators must not leave the winner's token list
    // paired with the loser's optional indices.
    store.setCtorOptional(target, optional);
  });
}

/**
 * Marks a constructor dependency as optional: when the token has no provider,
 * the argument receives `undefined` instead of failing construction.
 *
 * Used inside {@linkcode Inject}, in the position of the argument it describes.
 *
 * `Optional` means the dependency is **absent**, not that construction may
 * fail: a token that IS provided is resolved normally, and an error thrown
 * while building it — a circular dependency, a throwing factory — propagates
 * rather than being swallowed into `undefined`.
 *
 * String tokens work with the DI container or the kernel's service registry.
 * Tokens from `createToken()` require DiPlugin.
 *
 * @param token - The string or typed token to resolve when a provider exists
 * @returns An optional-token marker for use inside `@Inject`
 * @example
 * ```typescript
 * @Injectable()
 * @Inject(CAPABILITIES.DATABASE, Optional(CAPABILITIES.CACHE))
 * class ReportService {
 *   constructor(private db: Db, private cache?: ICacheStore) {}
 * }
 * ```
 * @since 0.2.0
 */
export function Optional(token: string | TypedToken): OptionalToken {
  return { token: checkedToken('token', token), optional: true };
}

function checkedToken(label: string, token: unknown): string | InjectionToken<unknown> {
  if (typeof token === 'function') {
    throw new TypeError(
      `${label}: received the class ${token.name === '' ? '(anonymous)' : token.name}; ` +
        'pass a string or a token from createToken()',
    );
  }
  if (typeof token === 'object' && token !== null && 'name' in token) {
    checks.required.text(`${label}.name`, token.name);
    return token as InjectionToken<unknown>;
  }
  return checks.required.text(label, token);
}
