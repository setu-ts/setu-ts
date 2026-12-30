/**
 * Construction-time validation of `AuthPluginOptions.issuers`. Internal.
 *
 * Every refusal here is a configuration that would silently weaken
 * verification, so it throws when `AuthPlugin(...)` is called rather than
 * degrading at request time.
 *
 * @module
 */

import type { IPrincipal } from '@setu-ts/common';
import type { IssuerAlgorithm, TrustedIssuer } from '../interfaces/index.ts';
import { AuthPluginConfigurationError } from '../errors.ts';
import { isLoopbackName, isLoopbackAddress } from '../utils/loopback.ts';
import { SUPPORTED_ALGORITHMS } from './key-selection.ts';

/** Resolved key-set timings, in milliseconds. */
export interface KeySetTimings {
  readonly ttlMs: number;
  readonly minRefreshIntervalMs: number;
  readonly fetchTimeoutMs: number;
  readonly maxStaleMs: number;
}

/** A validated issuer entry with every default applied. */
export interface CompiledIssuer {
  readonly name: string;
  /** Verified tenant claim, if configured. @since 0.13.0 */
  readonly tenantClaim?: string;
  readonly issuer: string;
  /** One or more accepted `aud` values; a token must contain any of them. */
  readonly audiences: readonly string[];
  /** Explicit JWKS URL, or `null` when discovery supplies it. */
  readonly jwksUri: string | null;
  /** Discovery document URL, or `null` for an explicit JWKS URL. */
  readonly discoveryUrl: string | null;
  readonly algorithms: ReadonlySet<IssuerAlgorithm>;
  readonly clockToleranceSec: number;
  /** Whether the verifier requires the RFC 9068 `at+jwt` header type. */
  readonly requireAccessTokenType: boolean;
  readonly timings: KeySetTimings;
  readonly toPrincipal: (
    claims: Readonly<Record<string, unknown>>,
  ) => IPrincipal | null | Promise<IPrincipal | null>;
}

const DEFAULT_TIMINGS: KeySetTimings = {
  ttlMs: 10 * 60_000,
  minRefreshIntervalMs: 60_000,
  fetchTimeoutMs: 5_000,
  maxStaleMs: 24 * 60 * 60_000,
};

const DEFAULT_CLOCK_TOLERANCE_SEC = 30;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const MAX_CLOCK_TOLERANCE_SEC = 300;

/**
 * Whether a URL is `https`, or `http` on a localhost name or loopback address, written entirely in
 * printable ASCII (U+0021–U+007E). A URL with a space, a control character or a
 * non-ASCII code point is refused rather than normalized: the raw string is what
 * reaches a `Location` header, so an IDN host must be punycoded and a non-ASCII
 * path percent-encoded.
 *
 * @param value - Candidate URL
 * @returns `true` when acceptable
 */
export function isAcceptableUrl(value: string): boolean {
  return acceptableUrl(value, isLoopbackName);
}

/**
 * Accepts HTTPS or HTTP at literal loopback addresses and localhost, retaining
 * the printable-ASCII rule. Server fetches must not rely on DNS for loopback.
 * @param value - Candidate URL
 * @returns Whether the server may fetch it
 * @since 0.13.0
 */
export function isAcceptableFetchUrl(value: string): boolean {
  return acceptableUrl(value, isLoopbackAddress);
}

function acceptableUrl(value: string, loopback: (hostname: string) => boolean): boolean {
  // `new URL` silently strips TAB/CR/LF and trims spaces, so a check on the
  // PARSED URL would pass a raw string that is then written verbatim into a
  // `Location` header — which `Headers` refuses, turning every login (and, on
  // the cookie strategy, logout) into a 500. The raw string is what is used, so
  // the raw string is what is checked — and only printable ASCII survives it:
  // `Headers` also refuses any code point above U+00FF (a raw IDN host, a
  // non-ASCII path, U+2028), and Latin-1 would go out as a bare non-UTF-8 byte.
  // A provider publishes its endpoints percent-encoded and punycoded.
  if (/[^\u0021-\u007e]/.test(value)) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') {
    return true;
  }
  return url.protocol === 'http:' && loopback(url.hostname);
}

/**
 * Builds the discovery URL, removing ONE terminating `/` from the issuer
 * (OpenID Connect Discovery §4), so an Auth0-style issuer ending in `/` does
 * not yield `…//.well-known`.
 *
 * @param issuer - The configured issuer
 * @returns The discovery document URL
 */
export function discoveryUrlFor(issuer: string): string {
  const base = issuer.endsWith('/') ? issuer.slice(0, -1) : issuer;
  return `${base}/.well-known/openid-configuration`;
}

function refuse(name: string, reason: string): never {
  throw new AuthPluginConfigurationError(`auth-plugin: issuers['${name}'] ${reason}`);
}

/**
 * Normalizes an issuer's `audience` to a non-empty list of non-empty strings.
 *
 * @param name - The issuer name, for the refusal message
 * @param audience - The configured audience or list
 * @returns The accepted audiences, frozen and in configuration order
 * @throws {AuthPluginConfigurationError} On an empty list, an empty or
 *   non-string entry, or a duplicate
 */
function compileAudiences(name: string, audience: unknown): readonly string[] {
  if (typeof audience === 'string') {
    if (audience.length === 0) {
      refuse(name, 'needs a non-empty audience');
    }
    return Object.freeze([audience]);
  }
  if (!Array.isArray(audience)) {
    refuse(name, 'needs a non-empty audience');
  }
  if (audience.length === 0) {
    refuse(name, 'audience must not be an empty list');
  }
  const values: readonly unknown[] = audience;
  const seen = new Set<string>();
  const accepted: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string' || value.length === 0) {
      refuse(name, 'audience entries must be non-empty strings');
    }
    if (seen.has(value)) {
      refuse(name, `duplicate audience '${value}'`);
    }
    seen.add(value);
    accepted.push(value);
  }
  return Object.freeze(accepted);
}

function timing(name: string, key: keyof KeySetTimings, value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_TIMINGS[key];
  }
  if (!Number.isFinite(value) || value <= 0) {
    refuse(name, `keySet.${key} must be a finite positive number`);
  }
  // `fetchTimeoutMs` becomes a timer delay; a delay above 2^31-1 overflows
  // and fires almost immediately, aborting every fetch.
  if (key === 'fetchTimeoutMs' && value > MAX_TIMER_DELAY_MS) {
    refuse(name, `keySet.fetchTimeoutMs must not exceed ${MAX_TIMER_DELAY_MS}`);
  }
  return value;
}

/**
 * Validates and compiles the issuer list.
 *
 * @param issuers - The configured issuers
 * @returns The compiled entries, in configuration order
 * @throws {AuthPluginConfigurationError} On a duplicate name or issuer, an
 *   empty audience, an unsupported algorithm, an out-of-range clock tolerance
 *   or timing, a `ttlMs` or `minRefreshIntervalMs` above `maxStaleMs`, or a URL that is neither
 *   `https` nor loopback `http`
 */
export function compileIssuers(issuers: readonly TrustedIssuer[]): readonly CompiledIssuer[] {
  const names = new Set<string>();
  const issuerValues = new Set<string>();
  return issuers.map((entry) => {
    const name = entry.name;
    if (typeof name !== 'string' || name.length === 0) {
      throw new AuthPluginConfigurationError('auth-plugin: every issuer needs a non-empty name');
    }
    if (names.has(name)) {
      refuse(name, 'duplicates another issuer name');
    }
    names.add(name);
    if (typeof entry.issuer !== 'string' || entry.issuer.length === 0) {
      refuse(name, 'needs a non-empty issuer');
    }
    if (issuerValues.has(entry.issuer)) {
      refuse(name, `duplicates the issuer '${entry.issuer}'`);
    }
    issuerValues.add(entry.issuer);
    const audiences = compileAudiences(name, entry.audience);
    if (typeof entry.toPrincipal !== 'function') {
      refuse(name, 'needs a toPrincipal function');
    }
    if (
      entry.requireAccessTokenType !== undefined &&
      typeof entry.requireAccessTokenType !== 'boolean'
    ) {
      refuse(name, 'requireAccessTokenType must be a boolean');
    }

    if (
      entry.tenantClaim !== undefined &&
      (typeof entry.tenantClaim !== 'string' || entry.tenantClaim.length === 0)
    ) {
      refuse(name, 'tenantClaim must be a non-empty string');
    }
    const algorithms = entry.algorithms ?? SUPPORTED_ALGORITHMS;
    if (!Array.isArray(algorithms)) {
      refuse(name, 'algorithms must be an array');
    }
    if (algorithms.length === 0) {
      refuse(name, 'algorithms must not be empty');
    }
    for (const algorithm of algorithms) {
      if (!(SUPPORTED_ALGORITHMS as readonly string[]).includes(algorithm)) {
        refuse(
          name,
          `algorithm '${String(algorithm)}' is not supported (${SUPPORTED_ALGORITHMS.join(', ')})`,
        );
      }
    }

    const tolerance = entry.clockToleranceSec ?? DEFAULT_CLOCK_TOLERANCE_SEC;
    if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > MAX_CLOCK_TOLERANCE_SEC) {
      refuse(name, `clockToleranceSec must be a finite number in [0, ${MAX_CLOCK_TOLERANCE_SEC}]`);
    }

    let jwksUri: string | null = null;
    let discoveryUrl: string | null = null;
    // Plain-JavaScript callers bypass the types: a non-object `keys` would make
    // `in` throw a bare TypeError, and a non-string URL would be coerced.
    const keys: unknown = entry.keys;
    if (typeof keys !== 'object' || keys === null) {
      refuse(name, 'keys must be { jwksUri } or { discovery: true }');
    }
    if ('jwksUri' in entry.keys) {
      jwksUri = entry.keys.jwksUri;
      if (typeof jwksUri !== 'string' || !isAcceptableFetchUrl(jwksUri)) {
        refuse(name, 'keys.jwksUri must be https, or http on localhost, 127.0.0.1 or [::1]');
      }
    } else if (entry.keys.discovery === true) {
      discoveryUrl = discoveryUrlFor(entry.issuer);
      if (!isAcceptableFetchUrl(discoveryUrl)) {
        refuse(
          name,
          'issuer must be an https URL, or http on localhost, 127.0.0.1 or [::1], for discovery',
        );
      }
    } else {
      refuse(name, 'keys must be { jwksUri } or { discovery: true }');
    }

    const keySet = entry.keySet ?? {};
    const timings: KeySetTimings = {
      ttlMs: timing(name, 'ttlMs', keySet.ttlMs),
      minRefreshIntervalMs: timing(name, 'minRefreshIntervalMs', keySet.minRefreshIntervalMs),
      fetchTimeoutMs: timing(name, 'fetchTimeoutMs', keySet.fetchTimeoutMs),
      maxStaleMs: timing(name, 'maxStaleMs', keySet.maxStaleMs),
    };
    // A set still fresh by its TTL must never be past the stale cap, or the
    // cap drops it while no refresh is due and a valid token is refused.
    if (timings.ttlMs > timings.maxStaleMs) {
      refuse(name, 'keySet.ttlMs must not exceed keySet.maxStaleMs');
    }
    // The next fetch must be allowed before the cap drops the set, or no key is
    // usable until the interval ends.
    if (timings.minRefreshIntervalMs > timings.maxStaleMs) {
      refuse(name, 'keySet.minRefreshIntervalMs must not exceed keySet.maxStaleMs');
    }
    return {
      name,
      ...(entry.tenantClaim === undefined ? {} : { tenantClaim: entry.tenantClaim }),
      issuer: entry.issuer,
      audiences,
      jwksUri,
      discoveryUrl,
      algorithms: new Set(algorithms),
      clockToleranceSec: tolerance,
      requireAccessTokenType: entry.requireAccessTokenType ?? false,
      timings,
      toPrincipal: entry.toPrincipal,
    };
  });
}
