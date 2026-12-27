/**
 * Checks for the values a container and its builder receive: the lifecycle
 * scope, the external resolver, and one provider registration.
 *
 * @module
 */
import { describeValueKind, optionChecks } from '@setu-ts/common';
import type { ServiceScope } from '@setu-ts/common';

import type { ExternalResolver } from './container.ts';

const checks = optionChecks('di-plugin');

/** The lifecycle scopes a provider can name. */
const SCOPES = ['singleton', 'scoped', 'transient'] as const;

/**
 * Reads a lifecycle scope.
 *
 * @param name - The option's name, for the message
 * @param value - The scope as given
 * @returns The checked scope, or `undefined` when left out
 * @throws {TypeError} When the value is not one of the three scopes
 * @since 0.15.0
 * @internal
 */
export function readScope(name: string, value: ServiceScope | undefined): ServiceScope | undefined {
  return checks.oneOf(name, value, SCOPES);
}

/**
 * Reads a lifecycle scope that must be given.
 *
 * @param name - The option's name, for the message
 * @param value - The scope as given
 * @returns The checked scope
 * @throws {TypeError} When the value is not one of the three scopes
 * @since 0.15.0
 * @internal
 */
export function readRequiredScope(name: string, value: ServiceScope): ServiceScope {
  return checks.required.oneOf(name, value, SCOPES);
}

/**
 * Reads the external resolver, whose methods are later called on it.
 *
 * @param value - The resolver as given
 * @returns The resolver, or `undefined` when left out
 * @throws {TypeError} When it is not an object with `has` and `resolve`
 * @since 0.15.0
 * @internal
 */
export function readExternalResolver(
  value: ExternalResolver | undefined,
): ExternalResolver | undefined {
  const resolver = checks.object('externalResolver', value);
  if (resolver === undefined) return undefined;
  checks.required.func('externalResolver.has', resolver.has);
  checks.required.func('externalResolver.resolve', resolver.resolve);
  return resolver;
}

/**
 * Checks one registration when it is received: the token, the provider with
 * its class or factory and its dependency list, and the options.
 *
 * @param token - The token as given
 * @param provider - The provider as given
 * @param options - The registration options as given
 * @throws {TypeError} Naming the first wrong value
 * @since 0.15.0
 * @internal
 */
export function checkRegistration(token: unknown, provider: unknown, options: unknown): void {
  checkToken('token', token);
  const recipe = checks.required.object('provider', provider as Record<string, unknown>);
  if (!('useValue' in recipe)) {
    const builds = 'useClass' in recipe ? 'useClass' : 'useFactory';
    checks.required.func(`provider.${builds}`, recipe[builds] as () => unknown);
    checkInject(recipe['inject']);
  }
  const given = checks.object('options', options as Record<string, unknown> | undefined);
  readScope('scope', given?.['scope'] as ServiceScope | undefined);
  checks.func('dispose', given?.['dispose'] as (() => unknown) | undefined);
}

/** Checks a dependency list; an entry is a token, or a token with an `optional` flag. */
function checkInject(inject: unknown): void {
  if (inject === undefined) return;
  if (!Array.isArray(inject)) {
    throw new TypeError(
      `di-plugin: 'provider.inject' must be a list of tokens; received ` +
        `${describeValueKind(inject)}. For one entry, use [value].`,
    );
  }
  for (let index = 0; index < inject.length; index++) {
    const name = `provider.inject[${index}]`;
    const entry: unknown = inject[index];
    if (typeof entry === 'object' && entry !== null && 'optional' in entry) {
      checks.required.boolean(`${name}.optional`, entry.optional as boolean);
      checkToken(`${name}.token`, (entry as { readonly token?: unknown }).token);
    } else {
      checkToken(name, entry);
    }
  }
}

/** Checks a token: text, a class, or a token made by `createToken`. */
function checkToken(name: string, token: unknown): void {
  if (typeof token === 'string') {
    checks.required.text(name, token);
    return;
  }
  if (typeof token === 'function') return;
  if (
    typeof token === 'object' &&
    token !== null &&
    typeof (token as { readonly name?: unknown }).name === 'string'
  ) {
    return;
  }
  throw new TypeError(
    `di-plugin: '${name}' must be a string, a class or a token from createToken(); received ` +
      `${describeValueKind(token)}.`,
  );
}
