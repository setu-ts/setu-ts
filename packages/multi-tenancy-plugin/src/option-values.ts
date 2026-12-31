/**
 * Option checks of the multi-tenancy plugin. The plugin reads its options
 * through the readers here when it is constructed, and each exported class
 * reads its own options through the same reader, so both refuse the same
 * values. Each reader takes the options object as it was given, reads the
 * members it knows and checks each one. Internal: not exported from
 * `src/index.ts`.
 *
 * @module
 */
import { describeValueKind, optionChecks } from '@setu-ts/common';
import type { ITenantDataStore, ITenantIsolationStrategy, RegistryFactory } from '@setu-ts/common';
import type {
  HeaderResolverOptions,
  JwtResolverOptions,
  PathResolverOptions,
  SubdomainResolverOptions,
  TenantCacheOptions,
} from './interfaces/index.ts';

/** Every refusal names the package directory. @since 0.15.0 */
export const checks: ReturnType<typeof optionChecks> = optionChecks('multi-tenancy-plugin');

/** An HTTP header name: the token characters of RFC 9110. */
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Reads an HTTP header name: clean text of token characters only.
 *
 * @param name - The option, for the message
 * @param value - The received value
 * @returns The header name, or `undefined` when the option is absent
 * @throws {TypeError} When the value is not text or holds a character outside the token set
 */
function readHeaderName(name: string, value: string | undefined): string | undefined {
  const text = checks.text(name, value);
  if (text !== undefined && !HEADER_NAME.test(text)) {
    throw new TypeError(
      "multi-tenancy-plugin: '" +
        name +
        "' must be an HTTP header name, its characters limited to letters, digits and " +
        "!#$%&'*+-.^_`|~; received a string holding another character.",
    );
  }
  return text;
}

/** The members of `SubdomainResolverOptions`, read once. */
export interface SubdomainSettings {
  readonly baseDomain: string | undefined;
}

/**
 * Reads the subdomain options. The base domain is stored in lower case, the
 * form a request host is parsed to.
 *
 * @param options - The options, or `undefined` when none were given
 * @returns The base domain, or `undefined` when it is absent
 * @throws {TypeError} When the base domain is not text or starts with a dot
 * @since 0.15.0
 */
export function readSubdomainOptions(
  options: SubdomainResolverOptions | undefined,
): SubdomainSettings {
  checks.object('subdomain', options);
  const baseDomain = checks.text(
    'subdomain.baseDomain',
    options === undefined ? undefined : options.baseDomain,
  );
  if (baseDomain !== undefined && baseDomain.startsWith('.')) {
    throw new TypeError(
      "multi-tenancy-plugin: 'subdomain.baseDomain' must be a domain without a leading dot, " +
        "for example 'example.com'; received a string starting with '.'.",
    );
  }
  return { baseDomain: baseDomain?.toLowerCase() };
}

/**
 * Reads the header options.
 *
 * @param options - The options, or `undefined` when none were given
 * @returns The header name, or `undefined` when it is absent
 * @throws {TypeError} When the header name is not an HTTP header name
 * @since 0.15.0
 */
export function readHeaderOptions(options: HeaderResolverOptions | undefined): {
  readonly name: string | undefined;
} {
  checks.object('header', options);
  return {
    name: readHeaderName('header.name', options === undefined ? undefined : options.name),
  };
}

/**
 * Reads the path options.
 *
 * @param options - The options, or `undefined` when none were given
 * @returns The segment index, or `undefined` when it is absent
 * @throws {RangeError} When the segment index is not a whole number of at least 0
 * @since 0.15.0
 */
export function readPathOptions(options: PathResolverOptions | undefined): {
  readonly segment: number | undefined;
} {
  checks.object('path', options);
  return {
    segment: checks.number('path.segment', options === undefined ? undefined : options.segment, {
      integer: true,
      min: 0,
    }),
  };
}

/** The members of `JwtResolverOptions` as text, read once. */
export interface JwtSettings {
  readonly claim: string | undefined;
  readonly headerName: string | undefined;
}

/**
 * Reads the JWT options. The object itself is kept by the resolver, so its
 * `decode` is called on it.
 *
 * @param options - The options, or `undefined` when none were given
 * @returns The checked claim and header name, or `undefined` when no options were given
 * @throws {TypeError} When the claim is not clean text, the header name is not an HTTP
 *   header name, or `decode` is not a function
 * @since 0.15.0
 */
export function readJwtOptions(options: JwtResolverOptions | undefined): JwtSettings | undefined {
  if (options === undefined) return undefined;
  checks.required.object('jwt', options);
  const claim = checks.text('jwt.claim', options.claim);
  const headerName = readHeaderName('jwt.headerName', options.headerName);
  checks.func('jwt.decode', options.decode);
  return { claim, headerName };
}

/**
 * Reads the cache-prefix options into a copy that holds only its two members.
 *
 * @param options - The options, or `undefined` when none were given
 * @returns The checked members
 * @throws {TypeError} When `prefix` is not a boolean or the separator is not text
 * @since 0.15.0
 */
export function readCacheOptions(options: TenantCacheOptions | undefined): TenantCacheOptions {
  if (options === undefined) return {};
  checks.required.object('cache', options);
  const prefix = checks.boolean('cache.prefix', options.prefix);
  const separator = readSeparator(options.separator);
  return {
    ...(prefix !== undefined && { prefix }),
    ...(separator !== undefined && { separator }),
  };
}

/**
 * Reads the cache-key separator: clean text that does not start with a digit,
 * so the length prefix of a key stays unambiguous.
 *
 * @param separator - The separator, or `undefined` when it is absent
 * @returns The separator, or `undefined` when it is absent
 * @throws {TypeError} When the separator is not clean text or starts with a digit
 * @since 0.15.0
 */
export function readSeparator(separator: string | undefined): string | undefined {
  const text = checks.text('cache.separator', separator);
  if (text !== undefined && /^[0-9]/.test(text)) {
    throw new TypeError(
      "multi-tenancy-plugin: 'cache.separator' must be text that does not start with a digit; " +
        'received a string starting with a digit.',
    );
  }
  return text;
}

/**
 * Reads an HTTP status the tenant middleware answers with: a whole number
 * from 400 to 499.
 *
 * @param name - The option, for the message
 * @param status - The status, or `undefined` when it is absent
 * @returns The status, or `undefined` when it is absent
 * @throws {RangeError} When the status is not a whole number from 400 to 499
 * @since 0.15.0
 */
export function readStatus(name: string, status: number | undefined): number | undefined {
  return checks.number(name, status, { integer: true, min: 400, max: 499 });
}

/** The method each isolation kind carries. */
const STRATEGY_METHODS = {
  column: 'getTenantColumn',
  schema: 'resolveSchema',
  database: 'resolveDatabase',
} as const;

/**
 * Checks that a value is an isolation strategy: one of the three kinds, with
 * the method its kind names.
 *
 * @param name - The option, for the message
 * @param value - The received value
 * @throws {TypeError} When the value is not an object, its kind is not one of
 *   `column`, `schema` and `database`, or the method of its kind is missing
 * @since 0.15.0
 */
export function checkIsolationStrategy(
  name: string,
  value: unknown,
): asserts value is ITenantIsolationStrategy {
  if (typeof value !== 'object' || value === null) {
    throw new TypeError(
      `multi-tenancy-plugin: '${name}' must be an isolation strategy instance; received ` +
        `${describeValueKind(value)}.`,
    );
  }
  const kind = checks.required.oneOf(`${name}.kind`, (value as { readonly kind?: unknown }).kind, [
    'column',
    'schema',
    'database',
  ]);
  const method = STRATEGY_METHODS[kind];
  // The shared check takes the declared type; a member is a function until refused.
  checks.required.func(
    `${name}.${method}`,
    (value as Record<string, unknown>)[method] as () => unknown,
  );
}

/**
 * Reads the `dataStore` option: a store instance or a factory function. The
 * instance's methods are checked where the plugin binds it.
 *
 * @param value - The option value
 * @returns The store or the factory, or `undefined` when the option is absent
 * @throws {TypeError} When the value is neither an object nor a function
 * @since 0.15.0
 */
export function readDataStore(
  value: unknown,
): ITenantDataStore | RegistryFactory<ITenantDataStore> | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'function') {
    return checks.func('dataStore', value as RegistryFactory<ITenantDataStore>);
  }
  // The object check refuses a promise, a list and the like by name.
  if (typeof value === 'object' && value !== null) {
    return checks.required.object('dataStore', value as ITenantDataStore);
  }
  throw new TypeError(
    `multi-tenancy-plugin: 'dataStore' must be an ITenantDataStore instance or a factory function; ` +
      `received ${describeValueKind(value)}.`,
  );
}
