/**
 * Compilation of the `resourceServer` option (M132 §3.4): validation, the
 * RFC 9728 §3.1 metadata path/URL derivation, and the document serialized once.
 *
 * The resource identifier comes from configuration only. Nothing here reads a
 * request's `Host` or `X-Forwarded-*` headers, so a spoofed host cannot make
 * the server publish metadata naming another resource.
 *
 * @module
 */

import type { IRequestContext, RequestOrigin } from '@setu-ts/common';
import { requestOriginOf } from '@setu-ts/common';
import type { ResourceServerOptions } from '../interfaces/index.ts';
import { AuthPluginConfigurationError } from '../errors.ts';
import { recordExtraAudience } from './extra-audience.ts';
import { isAcceptableUrl } from '../issuers/trusted-issuer.ts';
import type { CompiledIssuer } from '../issuers/trusted-issuer.ts';
import { isScopeToken } from './claims.ts';

/** The well-known prefix RFC 9728 §3.1 appends the resource's path to. */
const METADATA_PREFIX = '/.well-known/oauth-protected-resource';

/** A validated `resourceServer` option with every derived value applied. */
export interface CompiledResourceServer {
  /** The configured resource identifier, verbatim. */
  readonly resource: string;
  /** Route path the metadata document is served at. */
  readonly metadataPath: string;
  /** Absolute URL of the metadata document. */
  readonly metadataUrl: string;
  /** The RFC 9728 document, serialized exactly once. */
  readonly body: string;
}

/** Refuses a malformed resource server configuration. */
function refuse(reason: string): never {
  throw new AuthPluginConfigurationError(`auth-plugin: resourceServer ${reason}`);
}

/** Normalizes a configured list, refusing a non-array. */
function arrayOf(value: unknown, name: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    refuse(`${name} must be an array`);
  }
  return value;
}

/** Validates one authorization-server identifier. */
function compileAuthorizationServers(
  value: ResourceServerOptions['authorizationServers'],
  issuers: readonly CompiledIssuer[],
): readonly string[] {
  if (value === undefined) {
    return [...new Set(issuers.map((issuer) => issuer.issuer))];
  }
  const entries = arrayOf(value, 'authorizationServers');
  const servers: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== 'string' || !isAcceptableUrl(entry)) {
      refuse('authorizationServers entries must be https, or http on a localhost name');
    }
    servers.push(entry);
  }
  return servers;
}

/** Validates the advertised scope list. */
function compileScopesSupported(
  value: ResourceServerOptions['scopesSupported'],
): readonly string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  const entries = arrayOf(value, 'scopesSupported');
  const scopes: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== 'string' || !isScopeToken(entry)) {
      refuse('scopesSupported entries must be RFC 6749 scope tokens');
    }
    scopes.push(entry);
  }
  return scopes;
}

/**
 * Validates and compiles the `resourceServer` option.
 *
 * @param options - The configured resource server
 * @param issuers - The compiled issuers, whose `issuer` values default
 *   `authorizationServers`
 * @returns The compiled resource server, including its serialized document
 * @throws {AuthPluginConfigurationError} When the resource, an
 *   authorization-server URL, a scope or the resource name is unacceptable
 */
export function compileResourceServer(
  options: ResourceServerOptions,
  issuers: readonly CompiledIssuer[],
): CompiledResourceServer {
  const resource = options.resource;
  if (typeof resource !== 'string' || !isAcceptableUrl(resource)) {
    refuse('resource must be https, or http on a localhost name');
  }
  const url = new URL(resource);
  if (url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') {
    refuse('resource must carry no query, fragment or userinfo');
  }
  // The path becomes a router pattern: a `:name` or `*` segment would make the
  // metadata route match other paths, and URL parsing turns `\` into `/`, so the
  // published `resource` would differ from the path it is served at.
  if (
    resource.includes('\\') ||
    url.pathname.split('/').some((segment) => segment.startsWith(':') || segment.includes('*'))
  ) {
    refuse("resource path must not contain '\\', a ':' segment or '*'");
  }

  const authorizationServers = compileAuthorizationServers(options.authorizationServers, issuers);
  const scopesSupported = compileScopesSupported(options.scopesSupported);
  const resourceName = options.resourceName;
  if (
    resourceName !== undefined &&
    (typeof resourceName !== 'string' || resourceName.length === 0)
  ) {
    refuse('resourceName must be a non-empty string');
  }

  const resourcePath = url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname;
  const metadataPath = `${METADATA_PREFIX}${resourcePath}`;
  const metadataUrl = `${url.origin}${metadataPath}`;

  // RFC 9728 §3.2: every absent or empty member is omitted.
  const document: Record<string, unknown> = { resource };
  if (authorizationServers.length > 0) {
    document.authorization_servers = authorizationServers;
  }
  if (scopesSupported !== undefined && scopesSupported.length > 0) {
    document.scopes_supported = scopesSupported;
  }
  if (resourceName !== undefined) {
    document.resource_name = resourceName;
  }
  document.bearer_methods_supported = ['header'];

  return {
    resource,
    metadataPath,
    metadataUrl,
    body: JSON.stringify(document),
  };
}

/**
 * The per-host resource surface (M143l §3.7).
 *
 * When `resourceHosts` is configured, a request whose origin differs from the
 * configured `resource`'s and for which the predicate accepts it is served the
 * metadata document and challenge naming `resource` with its origin replaced by
 * the request's (path unchanged, so the route registration is unchanged), and a
 * token whose `aud` is that substituted resource is accepted on that host's
 * requests only (the RFC 8707 binding).
 *
 * The predicate is application code, so it runs at most once per challenge or
 * metadata request, and the per-origin document body is built on demand and
 * cached per origin in a bounded LRU (1,000 entries). A throw is treated as
 * `false` and warned once; a substituted URL that fails the same `isAcceptableUrl`
 * check as the configured `resource` (https, or http on a localhost name) uses
 * the fixed value and is warned once per origin.
 *
 * The per-host document is `public, max-age=300`: it is correct in a shared
 * cache because the cache keys on the host the origin was derived from, which
 * holds for a proxy that sets `X-Forwarded-Host` from `Host`.
 *
 * @module
 */

/** The LRU bound for the per-origin document cache. */
const RESOURCE_HOSTS_CACHE_LIMIT = 1000;

/**
 * The per-host resource surface. The metadata route, the Bearer challenge and
 * the issuer strategy all read the resource through it, so the predicate runs
 * once per request and the per-origin document is built once per origin.
 */
export interface ResourceHosts {
  /**
   * The resource identifier for a request context (the challenge reads it here
   * to derive the `resource_metadata` URL).
   * @param ctx - The request context
   * @returns The configured resource, or the substituted one when the predicate
   *   accepts the request's origin
   */
  resourceFor(ctx: IRequestContext): string;
  /**
   * The resource identifier for a bare request (the issuer strategy reads it
   * here: a strategy receives an `IRequest`, not a context, so it uses the
   * request-URL origin — the same fallback `requestOriginOf` uses without
   * http-security).
   * @param request - The incoming request
   * @returns The configured resource, or the substituted one when the predicate
   *   accepts the request's URL origin
   */
  resourceForRequest(request: { readonly url: string }): string;
  /**
   * Records the accepted extra audience for a request (M143l §3.7, revised):
   * the request's substituted resource, computed from the proxy-aware origin
   * the challenge and the metadata document use, and stored where the issuer
   * strategy — which receives the request, not the context — can read it.
   * `undefined` when the request's resource is the fixed value (the base host,
   * or a host the predicate does not accept), in which case the configured
   * `audience` alone is accepted, as before. A token for one tenant host is
   * refused on every other host (the RFC 8707 binding).
   * @param ctx - The request context
   */
  recordExtraAudienceFor(ctx: IRequestContext): void;
  /**
   * The serialized metadata document for a request context (the metadata route
   * serves it). The configured document when the request's origin is the
   * configured one, or the predicate does not accept it.
   * @param ctx - The request context
   * @returns The document body
   */
  documentFor(ctx: IRequestContext): string;
  /**
   * The metadata URL for a request context (the challenge's
   * `resource_metadata`). The path is unchanged; only the origin follows the
   * resource.
   * @param ctx - The request context
   * @returns The metadata URL
   */
  metadataUrlFor(ctx: IRequestContext): string;
  /**
   * The number of per-origin documents currently cached.
   * @returns The cache size
   */
  size(): number;
}

/**
 * Builds the per-host resource surface for a compiled resource server.
 *
 * @param compiled - The compiled resource server (its `resource` is the fixed
 *   value, its `body` the fixed document)
 * @param predicate - The `resourceHosts` predicate, or `undefined` to keep the
 *   fixed value for every request
 * @param warn - Where a predicate throw or an unacceptable substituted URL is
 *   reported (at most once each, per origin)
 * @returns The resource surface
 */
export function createResourceHosts(
  compiled: CompiledResourceServer,
  predicate: ((origin: RequestOrigin) => boolean) | undefined,
  warn: (message: string) => void,
): ResourceHosts {
  if (predicate === undefined) {
    return {
      resourceFor: () => compiled.resource,
      resourceForRequest: () => compiled.resource,
      recordExtraAudienceFor: () => {},
      documentFor: () => compiled.body,
      metadataUrlFor: () => compiled.metadataUrl,
      size: () => 0,
    };
  }
  const base = new URL(compiled.resource);
  // The per-origin document differs from the fixed one only in its `resource`
  // member, so it is derived by rewriting that one field rather than re-run
  // through `compileResourceServer`.
  const documentFor = (resource: string): string =>
    JSON.stringify({ ...JSON.parse(compiled.body), resource });
  const cache = new Map<string, { readonly resource: string; readonly body: string }>();
  // Bounded like the document cache: an attacker can choose a fresh host per
  // request, and the side set must not grow without bound (review M1). Once the
  // cap is reached, new origins are dropped without warning, so a flood of
  // hosts warns at most `RESOURCE_HOSTS_CACHE_LIMIT` times in total.
  const warned = new Set<string>();
  let warnedThrow = false;
  const warnOnce = (origin: string, message: string): void => {
    if (warned.has(origin)) {
      return;
    }
    if (warned.size >= RESOURCE_HOSTS_CACHE_LIMIT) {
      return;
    }
    warned.add(origin);
    warn(message);
  };
  const resolve = (origin: RequestOrigin): { readonly resource: string; readonly body: string } => {
    if (origin.origin === base.origin) {
      return { resource: compiled.resource, body: compiled.body };
    }
    let accepted: boolean;
    try {
      accepted = predicate(origin);
    } catch {
      // A throwing predicate is treated as `false` and warned once.
      if (!warnedThrow) {
        warnedThrow = true;
        warn('auth-plugin: resourceServer.resourceHosts predicate threw; treating as false');
      }
      accepted = false;
    }
    if (!accepted) {
      return { resource: compiled.resource, body: compiled.body };
    }
    const substituted = `${origin.origin}${base.pathname}`;
    if (!isAcceptableUrl(substituted)) {
      warnOnce(
        origin.origin,
        `auth-plugin: resourceServer.resourceHosts substituted resource '${substituted}' is not acceptable; using the fixed resource`,
      );
      return { resource: compiled.resource, body: compiled.body };
    }
    const cached = cache.get(origin.origin);
    if (cached !== undefined) {
      // LRU: move the entry to the most-recent position.
      cache.delete(origin.origin);
      cache.set(origin.origin, cached);
      return cached;
    }
    const entry = { resource: substituted, body: documentFor(substituted) };
    if (cache.size >= RESOURCE_HOSTS_CACHE_LIMIT) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) {
        cache.delete(oldest);
      }
    }
    cache.set(origin.origin, entry);
    return entry;
  };
  const originOf = (request: { readonly url: string }): RequestOrigin => {
    const url = new URL(request.url);
    const protocol: 'http' | 'https' = url.protocol === 'https:' ? 'https' : 'http';
    return { protocol, host: url.host, origin: `${protocol}://${url.host}` };
  };
  return {
    resourceFor: (ctx) => resolve(requestOriginOf(ctx)).resource,
    resourceForRequest: (request) => resolve(originOf(request)).resource,
    recordExtraAudienceFor: (ctx) => {
      // The audience follows the same proxy-aware origin as the challenge and
      // the metadata document, never the request URL (review H2).
      const origin = requestOriginOf(ctx);
      const resource = resolve(origin).resource;
      recordExtraAudience(ctx.request, resource === compiled.resource ? undefined : resource);
    },
    documentFor: (ctx) => resolve(requestOriginOf(ctx)).body,
    metadataUrlFor: (ctx) => {
      const origin = requestOriginOf(ctx);
      const resource = resolve(origin).resource;
      return resource === compiled.resource
        ? compiled.metadataUrl
        : `${origin.origin}${compiled.metadataPath}`;
    },
    size: () => cache.size,
  };
}
