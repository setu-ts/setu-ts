/**
 * API versioning strategies for the kernel router.
 *
 * `'uri'` is the default: a route with a `version` is registered at
 * `/<version><path>` and the kernel keys routes exactly as before. `'header'`
 * and `'media-type'` resolve the request's version at dispatch and key routes
 * with it, so one method and path may answer several versions.
 *
 * @module
 */
import { parseAcceptHeader, optionChecks } from '@setu-ts/common';
import type { RouteVersionSelector } from '@setu-ts/common';

const checks = optionChecks('kernel');

/** The three strategies `versioning.strategy` may name. */
const STRATEGIES = ['uri', 'header', 'media-type'] as const;

/**
 * How the application resolves a route's API version.
 *
 * `'uri'` (the default) keeps the version in the path; `'header'` reads one
 * request header; `'media-type'` reads one `Accept` parameter.
 *
 * @example
 * ```typescript
 * createApplication({
 *   versioning: { strategy: 'header', header: 'X-API-Version', defaultVersion: '1' },
 * });
 * ```
 * @since 0.14.0
 */
export type VersioningStrategy =
  | {
      /** The version is part of the route path (`/<version><path>`). */
      readonly strategy: 'uri';
      /** Accepted for symmetry; `'uri'` never applies it. */
      readonly defaultVersion?: string;
    }
  | {
      /** The version comes from one request header. */
      readonly strategy: 'header';
      /**
       * The header name, matched case-insensitively by `Headers`. Must be an
       * RFC 9110 token; anything else is refused at construction.
       */
      readonly header: string;
      /** Version used when the header is absent or empty. */
      readonly defaultVersion?: string;
    }
  | {
      /** The version comes from one parameter on an `Accept` media range. */
      readonly strategy: 'media-type';
      /** The Accept parameter name, matched case-insensitively. */
      readonly parameter: string;
      /** Version used when no acceptable media range carries the parameter. */
      readonly defaultVersion?: string;
    };

/**
 * A versioning configuration with its validation applied.
 *
 * @since 0.14.0
 */
export type ResolvedVersioning =
  | { readonly strategy: 'uri'; readonly defaultVersion: string | undefined }
  | {
      readonly strategy: 'header';
      readonly header: string;
      readonly defaultVersion: string | undefined;
    }
  | {
      readonly strategy: 'media-type';
      readonly parameter: string;
      readonly defaultVersion: string | undefined;
    };

/** A version id under the `'header'` and `'media-type`' strategies. */
const VERSION_ID = /^[A-Za-z0-9._-]+$/;

/**
 * An RFC 9110 token (§5.6.2): the grammar a header field name must satisfy.
 * An invalid name would make `Headers.get` return nothing for every request.
 */
const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Reports whether a version id is admissible under `'header'` and
 * `'media-type'`.
 *
 * @param value - The version to check
 * @returns `true` for one token of `[A-Za-z0-9._-]+`
 * @since 0.14.0
 */
export function isVersionId(value: string): boolean {
  return VERSION_ID.test(value);
}

/**
 * Validates and normalizes {@linkcode VersioningStrategy}.
 *
 * White space around a header or parameter name is dropped.
 *
 * @param strategy - The configured strategy, or `undefined` for `'uri'`
 * @returns The resolved configuration
 * @throws {TypeError} When `versioning` is not an object, `strategy` is
 *   not one of `'uri'`, `'header'` and `'media-type'`, `header` or `parameter`
 *   is missing or blank, a header name is not an RFC 9110 token, or
 *   `defaultVersion` is not a version id
 * @since 0.14.0
 */
export function resolveVersioning(strategy: VersioningStrategy | undefined): ResolvedVersioning {
  if (strategy === undefined) return { strategy: 'uri', defaultVersion: undefined };
  checks.required.object('versioning', strategy);
  checks.required.oneOf('versioning.strategy', strategy.strategy, STRATEGIES);
  switch (strategy.strategy) {
    case 'uri':
      return { strategy: 'uri', defaultVersion: defaultVersionOf(strategy) };
    case 'header': {
      const header = trimmed('versioning.header', strategy.header);
      if (header === '') {
        throw new TypeError(`versioning.header must be a non-empty header name.`);
      }
      if (!HTTP_TOKEN.test(header)) {
        throw new TypeError(
          `versioning.header '${header}' is not a valid HTTP header name. ` +
            `Use an RFC 9110 token: letters, digits and !#$%&'*+-.^\`|~ only.`,
        );
      }
      return { strategy: 'header', header, defaultVersion: defaultVersionOf(strategy) };
    }
    case 'media-type': {
      const parameter = trimmed('versioning.parameter', strategy.parameter);
      if (parameter === '') {
        throw new TypeError(`versioning.parameter must be a non-empty Accept parameter name.`);
      }
      return { strategy: 'media-type', parameter, defaultVersion: defaultVersionOf(strategy) };
    }
  }
}

/** Reads a header or parameter name, dropping white space at its edges. */
function trimmed(name: string, value: string): string {
  // A value that is not text has no `trim`; the check then refuses it by name.
  return typeof value === 'string' ? value.trim() : checks.required.text(name, value);
}

/** Reads a strategy's optional default version, which must be one version id. */
function defaultVersionOf(strategy: VersioningStrategy): string | undefined {
  const defaultVersion = checks.text('versioning.defaultVersion', strategy.defaultVersion);
  if (defaultVersion !== undefined && !isVersionId(defaultVersion)) {
    throw new TypeError(
      `versioning.defaultVersion '${defaultVersion}' is not a valid version id. ` +
        `Use letters, digits, '.', '_' and '-'.`,
    );
  }
  return defaultVersion;
}

/**
 * Describes where a request carries its version, for tools that document the
 * routes.
 *
 * @param versioning - The resolved configuration
 * @returns The selector, or `undefined` when the path carries the version
 * @since 0.15.0
 */
export function versionSelectorOf(
  versioning: ResolvedVersioning,
): RouteVersionSelector | undefined {
  switch (versioning.strategy) {
    case 'uri':
      return undefined;
    case 'header':
      return { in: 'header', name: versioning.header };
    case 'media-type':
      return { in: 'media-type', parameter: versioning.parameter };
  }
}

/**
 * Joins a version prefix onto a route path with the rule `@Version` used as a
 * path prefix: each part is trimmed, split on `/`, and empty segments dropped,
 * so `'v1'` + `/users` is `/v1/users` and `'api/v1'` + `/users` is
 * `/api/v1/users`. A trailing slash on the path survives (`/t/` → `/v1/t/`),
 * matching an unversioned route's own spelling.
 *
 * Under the `'uri'` strategy only: the version id is not token-checked
 * there, so any text `@Version` accepted keeps working as it did.
 *
 * @param version - The route's declared version, or `undefined`
 * @param path - The route path with a leading slash
 * @returns The path to register, prefixed when a version is declared
 * @since 0.14.0
 */
export function joinVersionPath(version: string | undefined, path: string): string {
  if (version === undefined) return path;
  const trailingSlash = path.length > 1 && path.endsWith('/');
  const segments: string[] = [];
  for (const part of [version, path]) {
    for (const segment of part.trim().split('/')) {
      if (segment !== '') segments.push(segment);
    }
  }
  const joined = `/${segments.join('/')}`;
  // A route's own trailing slash survives the prefix (`/t/` → `/v1/t/`); the
  // root path stays `/v1`, as the old join produced it.
  return trailingSlash && joined !== '/' ? `${joined}/` : joined;
}

/**
 * Reads a version parameter from an `Accept` header.
 *
 * The value comes from common's ONE `Accept` parser
 * ({@linkcode parseAcceptHeader}): media ranges with `q=0` are ignored, and
 * the version is taken from the HIGHEST-quality range carrying the parameter —
 * at an equal quality, the first range in header order wins. Parameter names
 * compare case-insensitively and a quoted value is unquoted, both done by the
 * parser. The value is returned literally — route registration has already
 * constrained ids to one token, and a request value that matches nothing
 * simply does not match a route.
 *
 * @param accept - The request's `Accept` header
 * @param parameter - The configured parameter name
 * @returns The version value, or `undefined` when no acceptable range carries it
 * @since 0.14.0
 */
export function versionFromAccept(
  accept: string | null | undefined,
  parameter: string,
): string | undefined {
  if (accept === null || accept === undefined) return undefined;
  const wanted = parameter.trim().toLowerCase();
  if (wanted === '') return undefined;
  let best: { readonly value: string; readonly q: number } | undefined;
  for (const range of parseAcceptHeader(accept)) {
    if (range.q <= 0) continue;
    const value = range.params[wanted];
    if (value === undefined || value === '') continue;
    // Strictly greater, so the first carrying range wins an equal quality.
    if (best === undefined || range.q > best.q) {
      best = { value, q: range.q };
    }
  }
  return best?.value;
}

/**
 * Reads a version from one request header.
 *
 * @param value - The header value, or `null` when absent
 * @returns The trimmed non-empty value, or `undefined`
 * @since 0.14.0
 */
export function versionFromHeader(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}
