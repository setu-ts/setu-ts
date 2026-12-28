/**
 * Checks for plugin options that would otherwise be read as "off".
 *
 * An empty `jwt.audience` (an unset environment variable read with `?? ''`) must
 * not turn the audience check off, so a blank or non-text value is refused when
 * the plugin is built. Internal: never exported from the package barrel.
 *
 * @module
 */

import type { AuthPluginOptions } from '../interfaces/index.ts';
import { describeValueKind, optionChecks } from '@setu-ts/common';
import { AuthPluginConfigurationError } from '../errors.ts';

/** RFC 9110 §5.6.2 `token`: what a header name and an authentication scheme are. */
const HTTP_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** Shows refused text and numbers as themselves, and every other value as its kind. */
export function shown(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number'
    ? String(value)
    : describeValueKind(value);
}

/**
 * Reads an optional text option.
 *
 * @param value - The option as given
 * @param name - The option, as the application writes it
 * @returns The text, or `undefined` when the option is absent
 * @throws {AuthPluginConfigurationError} When it is present but blank or not text
 */
export function optionalText(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new AuthPluginConfigurationError(
      `auth-plugin: ${name} must be a non-empty string, or left out; received ${describeValueKind(value)}`,
    );
  }
  return value;
}

/** {@linkcode optionalText} for a header name or an authentication scheme. */
export function optionalHttpToken(value: unknown, name: string): string | undefined {
  const text = optionalText(value, name);
  if (text !== undefined && !HTTP_TOKEN.test(text)) {
    throw new AuthPluginConfigurationError(
      `auth-plugin: ${name} must hold no spaces or separators, like 'x-api-key' or 'Bearer'`,
    );
  }
  return text;
}

/** Refuses a missing callback at construction rather than at the first request. */
function requireFunction(value: unknown, name: string): void {
  if (typeof value !== 'function') {
    throw new AuthPluginConfigurationError(
      `auth-plugin: ${name} must be a function; received ${describeValueKind(value)}`,
    );
  }
}

/**
 * Requires any text, the empty one included.
 *
 * @param value - The value as given
 * @param name - The option, as the application writes it
 * @param owner - The constructor or factory, named in the refusal
 * @returns The text
 * @throws {TypeError} When the value is not text, `undefined` included
 */
export function requireText(value: unknown, name: string, owner: string): string {
  if (typeof value !== 'string') {
    throw new TypeError(
      `${owner}: '${name}' must be a string; received ${describeValueKind(value)}`,
    );
  }
  return value;
}

/**
 * {@linkcode requireText} for an option that only `undefined` leaves out.
 *
 * @param value - The value as given
 * @param name - The option, as the application writes it
 * @param owner - The constructor or factory, named in the refusal
 * @returns The text, or `undefined` when the option is absent
 * @throws {TypeError} When it is present but not text; `null` is refused
 */
export function textOption(value: unknown, name: string, owner: string): string | undefined {
  return value === undefined ? undefined : requireText(value, name, owner);
}

/**
 * Checks the options every strategy reads, before an application exists.
 *
 * @param options - The plugin options
 * @throws {AuthPluginConfigurationError} Naming the first option that cannot be used
 */
export function checkStrategyOptions(options: AuthPluginOptions): void {
  const { jwt, apiKey, session, local, strategies } = options;
  if (jwt !== undefined) {
    optionalText(jwt.audience, 'jwt.audience');
    optionalText(jwt.issuer, 'jwt.issuer');
    optionalText(jwt.tenantClaim, 'jwt.tenantClaim');
    optionalHttpToken(jwt.header, 'jwt.header');
    optionalHttpToken(jwt.scheme, 'jwt.scheme');
    const algorithm: unknown = jwt.algorithm;
    if (algorithm !== undefined && algorithm !== 'HS256' && algorithm !== 'RS256') {
      throw new AuthPluginConfigurationError(
        `auth-plugin: jwt.algorithm must be 'HS256' or 'RS256', or left out; received ${describeValueKind(algorithm)}`,
      );
    }
  }
  if (apiKey !== undefined) {
    optionalHttpToken(apiKey.header, 'apiKey.header');
    requireFunction(apiKey.validate, 'apiKey.validate');
  }
  if (session !== undefined) requireFunction(session.toPrincipal, 'session.toPrincipal');
  if (local !== undefined) requireFunction(local.verify, 'local.verify');
  if (strategies === undefined) return;
  if (!Array.isArray(strategies)) {
    throw new AuthPluginConfigurationError(
      `auth-plugin: strategies must be a list; received ${describeValueKind(strategies)}`,
    );
  }
  strategies.forEach((strategy: unknown, index) => {
    const { name, authenticate } = (strategy ?? {}) as { name?: unknown; authenticate?: unknown };
    if (typeof name !== 'string' || name.trim() === '' || typeof authenticate !== 'function') {
      const entry = describeValueKind(strategy);
      const [member, value] =
        typeof name !== 'string' || name.trim() === ''
          ? ['name', name]
          : ['authenticate', authenticate];
      const received =
        entry === 'an object' ? `an object whose ${member} is ${describeValueKind(value)}` : entry;
      throw new AuthPluginConfigurationError(
        `auth-plugin: strategies[${index}] needs a non-empty name and an authenticate method; received ${received}`,
      );
    }
  });
}

/**
 * Requires an object that carries each method the owner calls, checked when the
 * owner is built rather than at the first call.
 *
 * The object is kept as given: its methods are later called on it, and nothing
 * is copied or bound.
 *
 * @param owner - The factory or constructor, named in the refusal
 * @param label - The option, as the application writes it (`store`, `runtime`)
 * @param value - The object as given; `undefined` and `null` are refused
 * @param methods - The names of the methods the owner calls on it
 * @returns The object, as given
 * @throws {TypeError} When the value is not an object, or a named method is missing
 */
export function requireMethods<T extends object>(
  owner: string,
  label: string,
  value: T | null | undefined,
  methods: readonly string[],
): T {
  // Any object may carry the methods, so the methods decide, not its class.
  if (
    value === undefined ||
    value === null ||
    (typeof value !== 'object' && typeof value !== 'function')
  ) {
    throw new TypeError(
      `${owner}: '${label}' must be an object; received ${describeValueKind(value)}`,
    );
  }
  const checks = optionChecks(owner);
  const holder = value as Readonly<Record<string, unknown>>;
  for (const method of methods) {
    checks.required.func(`${label}.${method}`, holder[method] as (() => unknown) | undefined);
  }
  return value;
}
