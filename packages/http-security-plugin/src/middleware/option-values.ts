/**
 * Option checks of the five HTTP security middlewares.
 *
 * Every middleware factory reads its options once through the reader for it,
 * and the plugin builds each middleware when it is constructed, so the plugin
 * and the standalone factories refuse the same values at the same point. Each
 * reader takes the options object as it was given, reads the members it knows
 * and checks each one. A concern switched off with `enabled: false` is checked
 * no further than `enabled`; IP security checks `forwardedHeader`, its conflict
 * with `ipHeader` and `trustForwardedHost` before `enabled`. Internal: not
 * exported from `src/index.ts`.
 *
 * @module
 */
import { describeValueKind, optionChecks } from '@setu-ts/common';
import type { PathPattern } from '@setu-ts/common';
import type { CorsOriginMatcher, CorsOptions } from './cors-middleware.ts';
import type { CsrfOptions } from './csrf-middleware.ts';
import type { IpSecurityOptions } from './ip-security-middleware.ts';
import type { RequestSizeOptions } from './request-size-middleware.ts';
import type {
  ContentSecurityPolicyOptions,
  SecurityHeadersOptions,
  StrictTransportSecurityOptions,
} from './security-headers-middleware.ts';

/** Every refusal names the package directory. */
const checks = optionChecks('http-security-plugin');

/** Shows refused text and numbers as themselves, and every other value as its kind. */
function shown(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number'
    ? String(value)
    : describeValueKind(value);
}

/** The values `X-Frame-Options` takes, in either case. @since 0.15.0 */
export const X_FRAME_OPTIONS: readonly string[] = ['DENY', 'SAMEORIGIN'];

/** The value `X-Content-Type-Options` takes. @since 0.15.0 */
export const X_CONTENT_TYPE_OPTIONS: readonly string[] = ['nosniff'];

/** The policies a `Referrer-Policy` header names, separated by commas. @since 0.15.0 */
export const REFERRER_POLICIES: readonly string[] = [
  'no-referrer',
  'no-referrer-when-downgrade',
  'origin',
  'origin-when-cross-origin',
  'same-origin',
  'strict-origin',
  'strict-origin-when-cross-origin',
  'unsafe-url',
];

/** The values `Cross-Origin-Opener-Policy` takes. @since 0.15.0 */
export const CROSS_ORIGIN_OPENER_POLICIES: readonly string[] = [
  'unsafe-none',
  'same-origin-allow-popups',
  'same-origin',
  'noopener-allow-popups',
];

/** The values `Cross-Origin-Embedder-Policy` takes. @since 0.15.0 */
export const CROSS_ORIGIN_EMBEDDER_POLICIES: readonly string[] = [
  'unsafe-none',
  'require-corp',
  'credentialless',
];

/** The values `Cross-Origin-Resource-Policy` takes. @since 0.15.0 */
export const CROSS_ORIGIN_RESOURCE_POLICIES: readonly string[] = [
  'same-origin',
  'same-site',
  'cross-origin',
];

/** An HTTP header name: the token characters of RFC 9110. */
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Reads an HTTP header name: clean text of token characters only.
 *
 * @param name - The option, for the message
 * @param value - The received value
 * @returns The header name, or `undefined` when the option is absent
 * @throws {TypeError} When the value is not text or holds a character outside the token set
 * @since 0.15.0
 */
export function readHeaderName(name: string, value: string | undefined): string | undefined {
  const text = checks.text(name, value);
  if (text !== undefined && !HEADER_NAME.test(text)) {
    throw new TypeError(
      "http-security-plugin: '" +
        name +
        "' must be an HTTP header name, its characters limited to letters, digits and " +
        "!#$%&'*+-.^_`|~; received a string holding another character.",
    );
  }
  return text;
}

/**
 * Reads `false`, an absent option, or one of the words exactly as written.
 */
function wordOrFalse(
  name: string,
  value: string | false | undefined,
  words: readonly string[],
): string | false | undefined {
  if (value === false || value === undefined) return value;
  return checks.oneOf(name, value, words);
}

/** A `report-to` parameter, the one an opener or embedder policy may carry. */
const REPORT_TO = /^[ \t]*;[ \t]*report-to="[^"\\]+"$/;

/**
 * Reads `false`, an absent option, or one of the words, which a `report-to`
 * parameter may follow; the text as given is what is sent.
 */
function policyOrFalse(
  name: string,
  value: string | false | undefined,
  words: readonly string[],
): string | false | undefined {
  if (typeof value === 'string') {
    const word = words.find(
      (known) => value.startsWith(`${known};`) || value.startsWith(`${known} `),
    );
    if (word !== undefined && REPORT_TO.test(value.slice(word.length))) return value;
  }
  return wordOrFalse(name, value, words);
}

/**
 * Reads `false`, an absent option, or one of the words in either case; the
 * text as given is what is sent.
 */
function wordInEitherCase(
  name: string,
  value: string | false | undefined,
  words: readonly string[],
): string | false | undefined {
  if (value === false || value === undefined) return value;
  if (
    typeof value === 'string' &&
    words.some((word) => word.toLowerCase() === value.toLowerCase())
  ) {
    return value;
  }
  return checks.oneOf(name, value, words);
}

/** The origin configuration the CORS middleware evaluates. */
export type CorsOrigin = true | false | string | readonly string[] | CorsOriginMatcher;

/** CORS options with every member checked, for a middleware that is on. */
export interface CorsSettings {
  readonly enabled: true;
  /** The origin configuration; an absent option is an empty allowlist. */
  readonly origin: CorsOrigin;
  readonly credentials: boolean;
  readonly methods: readonly string[];
  /** `undefined` echoes the preflight's requested headers; a list, `[]` included, allows its entries. */
  readonly allowedHeaders: readonly string[] | undefined;
  readonly exposedHeaders: readonly string[];
  readonly maxAge: number | undefined;
}

/** The methods a preflight advertises when `methods` is absent. */
const DEFAULT_METHODS: readonly string[] = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
];

const ORIGIN_RULE =
  '`origin: true` to reflect the request origin, `false`, one origin, a list of origins or a ' +
  "matcher function; each origin is text without '*' or ','";

/**
 * A non-HTTP origin's lower-case scheme and its authority, with no path, query,
 * fragment or userinfo. A browser keeps the letter case of such an authority.
 */
const SCHEME_AUTHORITY_ORIGIN = /^[a-z][a-z0-9+.-]*:\/\/[^\s/?#@]+$/;

/**
 * Checks one origin value in the form a browser sends it.
 *
 * @param option - The option, for the message
 * @param value - The origin text
 * @throws {TypeError} When the value cannot be an origin a browser sends
 */
function assertBrowserOrigin(option: string, value: string): void {
  const refused = (): TypeError =>
    new TypeError(
      `http-security-plugin: '${option}' must be an origin as a browser sends it: a lower-case ` +
        'scheme, without a default port, path or final slash; an http or https host is lower ' +
        'case too, while another scheme keeps the letter case of its authority.',
    );
  if (/[*,]/.test(value)) throw refused();
  if (value === 'null') return;
  if (value.startsWith('http://') || value.startsWith('https://')) {
    let origin: string | undefined;
    try {
      origin = new URL(value).origin;
    } catch {
      throw refused();
    }
    if (origin !== value) throw refused();
    return;
  }
  if (!SCHEME_AUTHORITY_ORIGIN.test(value)) throw refused();
}

function readCorsOrigin(value: CorsOptions['origin']): CorsOrigin {
  if (value === undefined) return [];
  if (value === true || value === false) return value;
  if (typeof value === 'function') return checks.required.func('cors.origin', value);
  if (typeof value === 'string') {
    const text = checks.required.text('cors.origin', value);
    if (/[*,]/.test(text)) {
      throw new TypeError(`http-security-plugin: 'cors.origin' must be ${ORIGIN_RULE}.`);
    }
    assertBrowserOrigin('cors.origin', text);
    return text;
  }
  if (Array.isArray(value)) {
    const list = checks.required.textList('cors.origin', value);
    if (list.some((entry) => /[*,]/.test(entry))) {
      throw new TypeError(`http-security-plugin: 'cors.origin' must be ${ORIGIN_RULE}.`);
    }
    for (const entry of list) assertBrowserOrigin('cors.origin', entry);
    return list;
  }
  throw new TypeError(
    `http-security-plugin: 'cors.origin' must be ${ORIGIN_RULE}; received ${describeValueKind(value)}.`,
  );
}

/**
 * Reads the CORS options. A wrong value throws here, when the middleware is built.
 *
 * @param options - The CORS configuration
 * @returns The settings of a middleware that is on, or `enabled: false`
 * @throws {TypeError} When an option is not of its documented form
 * @throws {RangeError} When `maxAge` is not a whole number of at least -1
 * @since 0.15.0
 */
export function readCorsOptions(options: CorsOptions): CorsSettings | { readonly enabled: false } {
  checks.required.object('cors', options);
  const enabled = checks.boolean('cors.enabled', options.enabled) ?? true;
  if (!enabled) return { enabled: false };

  const credentials = checks.boolean('cors.credentials', options.credentials) ?? false;
  const origin = readCorsOrigin(options.origin);
  // `origin: true` reflects whatever Origin the request carries. Combined with
  // credentials that is the classic CORS hole: every site the user visits can
  // read credentialed responses, because a reflected concrete origin bypasses
  // the browser's `*`-with-credentials prohibition. Fail at registration rather
  // than serving it — this package promises to be secure-by-default when
  // enabled. Name the origins, or use a matcher, when credentials are needed.
  if (origin === true && credentials) {
    throw new TypeError(
      'corsMiddleware: `origin: true` (reflect any origin) cannot be combined with ' +
        '`credentials: true` — every site could then read credentialed responses. ' +
        'List the allowed origins explicitly, or pass a CorsOriginMatcher.',
    );
  }
  const methods = checks.textList('cors.methods', options.methods) ?? DEFAULT_METHODS;
  // `undefined` and `[]` are DIFFERENT here: omitting the option opts into
  // echoing, while an explicit empty list keeps the strict deny-everything
  // behaviour a caller asked for.
  const allowedHeaders = checks.textList('cors.allowedHeaders', options.allowedHeaders);
  const exposedHeaders = checks.textList('cors.exposedHeaders', options.exposedHeaders) ?? [];
  const maxAge = checks.number('cors.maxAge', options.maxAge, { integer: true, min: -1 });

  return { enabled: true, origin, credentials, methods, allowedHeaders, exposedHeaders, maxAge };
}

/** CSRF options with every member checked, for a middleware that is on. */
export interface CsrfSettings {
  readonly enabled: true;
  readonly trustedOrigins: readonly string[];
  readonly customHeader: string | undefined;
  /** The exempt paths as given; `createPathMatcher` checks each one. */
  readonly exclude: readonly PathPattern[];
  readonly acceptNullOriginSameOrigin: boolean;
}

/**
 * Reads the CSRF options. A wrong value throws here, when the middleware is built.
 *
 * @param options - The CSRF configuration
 * @returns The settings of a middleware that is on, or `enabled: false`
 * @throws {TypeError} When an option is not of its documented form
 * @since 0.15.0
 */
export function readCsrfOptions(options: CsrfOptions): CsrfSettings | { readonly enabled: false } {
  checks.required.object('csrf', options);
  const enabled = checks.boolean('csrf.enabled', options.enabled) ?? true;
  if (!enabled) return { enabled: false };

  // Read once and refused when malformed: a string `'false'` would otherwise
  // read as truthy and silently keep the acceptance the caller tried to turn off.
  const acceptNullSameOrigin = options.acceptNullOriginSameOrigin;
  if (acceptNullSameOrigin !== undefined && typeof acceptNullSameOrigin !== 'boolean') {
    throw new TypeError(
      `csrfMiddleware: acceptNullOriginSameOrigin must be a boolean; received ${describeValueKind(acceptNullSameOrigin)}.`,
    );
  }
  const customHeader = readHeaderName('csrf.customHeader', options.customHeader);

  // Only an absent option is the empty list: `null` reaches the matcher's own check.
  const trustedOrigins = checks.textList('csrf.trustedOrigins', options.trustedOrigins) ?? [];
  for (const origin of trustedOrigins) assertBrowserOrigin('csrf.trustedOrigins', origin);
  return {
    enabled: true,
    trustedOrigins,
    customHeader,
    exclude: options.exclude === undefined ? [] : options.exclude,
    acceptNullOriginSameOrigin: acceptNullSameOrigin ?? true,
  };
}

/** Request-size options with every member checked, for a middleware that is on. */
export interface RequestSizeSettings {
  readonly enabled: true;
  readonly maxBodySize: number;
}

/** Maximum body size in bytes when `maxBodySize` is absent. */
const DEFAULT_MAX_BODY_SIZE = 1_048_576;

/**
 * Reads the request-size options. A wrong value throws here, when the middleware is built.
 *
 * @param options - The request-size configuration
 * @returns The settings of a middleware that is on, or `enabled: false`
 * @throws {TypeError} When `enabled` is not a boolean
 * @throws {RangeError} When `maxBodySize` is not a non-negative integer
 * @since 0.15.0
 */
export function readRequestSizeOptions(
  options: RequestSizeOptions,
): RequestSizeSettings | { readonly enabled: false } {
  checks.required.object('requestSize', options);
  const enabled = checks.boolean('requestSize.enabled', options.enabled) ?? true;
  if (!enabled) return { enabled: false };

  // Only an absent option takes the default: `null` reaches the check below.
  const maxBodySize =
    options.maxBodySize === undefined ? DEFAULT_MAX_BODY_SIZE : options.maxBodySize;
  // Refused here rather than per request: `NaN` (what `Number()` yields for an
  // unset environment variable) makes every comparison false and `Infinity`
  // admits everything, so either would silently disable the bound.
  if (!Number.isSafeInteger(maxBodySize) || maxBodySize < 0) {
    throw new RangeError(
      `requestSizeMiddleware: maxBodySize must be a non-negative integer, received ` +
        `${shown(maxBodySize)}.`,
    );
  }
  return { enabled: true, maxBodySize };
}

/** IP-security options with every member checked, for a middleware that is on. */
export interface IpSecuritySettings {
  readonly enabled: true;
  readonly trustProxy: boolean;
  readonly forwardedHeader: 'x-forwarded' | 'forwarded';
  readonly ipHeader: string;
  /** The trusted proxy list; absent when the member is left out. */
  readonly trustedProxies: readonly string[] | undefined;
  readonly proxyHops: number | undefined;
  readonly trustForwardedHost: boolean;
}

/**
 * Reads the IP-security options. A wrong value throws here, when the middleware is built.
 *
 * With `trustProxy: true`, a `trustedProxies` member that is present must be a
 * list; without the member the header's leftmost entry is the client.
 *
 * @param options - The IP-security configuration
 * @returns The settings of a middleware that is on, or `enabled: false`
 * @throws {TypeError} When an option is not of its documented form
 * @throws {Error} When `trustedProxies` and `proxyHops` are both set, or `proxyHops` is not a non-negative integer
 * @since 0.15.0
 */
export function readIpSecurityOptions(
  options: IpSecurityOptions,
): IpSecuritySettings | { readonly enabled: false } {
  checks.required.object('ipSecurity', options);
  const forwardedHeader =
    options.forwardedHeader === undefined ? 'x-forwarded' : options.forwardedHeader;
  if (forwardedHeader !== 'x-forwarded' && forwardedHeader !== 'forwarded') {
    throw new TypeError(
      `ipSecurityMiddleware: forwardedHeader must be 'x-forwarded' or 'forwarded'; received ${describeValueKind(forwardedHeader)}.`,
    );
  }
  if (forwardedHeader === 'forwarded' && options.ipHeader !== undefined) {
    throw new TypeError('ipSecurityMiddleware: forwardedHeader conflicts with ipHeader.');
  }
  // Only an absent option defaults: `null` is refused with the other non-booleans.
  const trustForwardedHost: unknown =
    options.trustForwardedHost === undefined ? false : options.trustForwardedHost;
  // A truthiness test would read the string 'false' from untyped configuration
  // as an opt-in and trust a client-written host.
  if (typeof trustForwardedHost !== 'boolean') {
    throw new TypeError(
      `ipSecurityMiddleware: trustForwardedHost must be a boolean, received ` +
        `${describeValueKind(trustForwardedHost)}.`,
    );
  }
  if (trustForwardedHost) {
    if (forwardedHeader === 'forwarded') {
      throw new TypeError(
        "ipSecurityMiddleware: trustForwardedHost conflicts with forwardedHeader: 'forwarded', " +
          "whose host= is read from the trusted proxy's own element.",
      );
    }
    if (options.trustProxy !== true || options.trustedProxies === undefined) {
      throw new TypeError(
        'ipSecurityMiddleware: trustForwardedHost requires trustProxy: true and trustedProxies; ' +
          'a forwarded host is believed only after a trusted socket peer.',
      );
    }
  }
  const enabled = checks.boolean('ipSecurity.enabled', options.enabled) ?? true;

  if (!enabled) {
    return { enabled: false };
  }

  const trustProxy = checks.boolean('ipSecurity.trustProxy', options.trustProxy) ?? false;
  const ipHeader = readHeaderName('ipSecurity.ipHeader', options.ipHeader) ?? 'X-Forwarded-For';
  // With `trustProxy`, a member that is present needs a value unless the other one has
  // one: a present `undefined` would otherwise read as the leftmost mode.
  const proxyHops = options.proxyHops;
  const trustedProxies =
    trustProxy && 'trustedProxies' in options && proxyHops === undefined
      ? checks.required.textList('ipSecurity.trustedProxies', options.trustedProxies)
      : checks.textList('ipSecurity.trustedProxies', options.trustedProxies);
  if (
    trustProxy &&
    'proxyHops' in options &&
    proxyHops === undefined &&
    trustedProxies === undefined
  ) {
    throw new TypeError(
      "ipSecurityMiddleware: 'ipSecurity.proxyHops' must be a non-negative integer; received " +
        'undefined. Leave the member out when no hop count is set.',
    );
  }

  if (trustedProxies !== undefined && proxyHops !== undefined) {
    throw new Error(
      'ipSecurityMiddleware: `trustedProxies` and `proxyHops` are mutually ' +
        'exclusive — they are two different answers to the same question ' +
        '(which entry in the forwarded chain is the client). Supply one.',
    );
  }

  // Refused here rather than per request: an out-of-domain hop count resolves
  // `undefined` for every caller, which degrades the rate limiter to one shared
  // `'anonymous'` bucket with no signal anywhere. `Number()` of an unset
  // environment variable is `NaN`, so this is a plausible input rather than a
  // hypothetical one.
  if (proxyHops !== undefined && (!Number.isSafeInteger(proxyHops) || proxyHops < 0)) {
    throw new Error(
      `ipSecurityMiddleware: proxyHops must be a non-negative integer, ` +
        `received ${shown(proxyHops)}. 0 selects the rightmost entry.`,
    );
  }

  return {
    enabled: true,
    trustProxy,
    forwardedHeader,
    ipHeader,
    trustedProxies,
    proxyHops,
    trustForwardedHost,
  };
}

function readContentSecurityPolicy(
  value: ContentSecurityPolicyOptions | false | undefined,
): ContentSecurityPolicyOptions | false | undefined {
  if (value === false || value === undefined) return value;
  const name = 'headers.contentSecurityPolicy';
  checks.required.object(name, value);
  const defaultSrc = checks.text(`${name}.defaultSrc`, value.defaultSrc);
  const scriptSrc = checks.text(`${name}.scriptSrc`, value.scriptSrc);
  const styleSrc = checks.text(`${name}.styleSrc`, value.styleSrc);
  const imgSrc = checks.text(`${name}.imgSrc`, value.imgSrc);
  const connectSrc = checks.text(`${name}.connectSrc`, value.connectSrc);
  const fontSrc = checks.text(`${name}.fontSrc`, value.fontSrc);
  const objectSrc = checks.text(`${name}.objectSrc`, value.objectSrc);
  const mediaSrc = checks.text(`${name}.mediaSrc`, value.mediaSrc);
  const frameSrc = checks.text(`${name}.frameSrc`, value.frameSrc);
  const workerSrc = checks.text(`${name}.workerSrc`, value.workerSrc);
  const manifestSrc = checks.text(`${name}.manifestSrc`, value.manifestSrc);
  const frameAncestors = checks.text(`${name}.frameAncestors`, value.frameAncestors);
  const baseUri = checks.text(`${name}.baseUri`, value.baseUri);
  const formAction = checks.text(`${name}.formAction`, value.formAction);
  const reportUri = checks.text(`${name}.reportUri`, value.reportUri);

  return {
    ...(defaultSrc !== undefined && { defaultSrc }),
    ...(scriptSrc !== undefined && { scriptSrc }),
    ...(styleSrc !== undefined && { styleSrc }),
    ...(imgSrc !== undefined && { imgSrc }),
    ...(connectSrc !== undefined && { connectSrc }),
    ...(fontSrc !== undefined && { fontSrc }),
    ...(objectSrc !== undefined && { objectSrc }),
    ...(mediaSrc !== undefined && { mediaSrc }),
    ...(frameSrc !== undefined && { frameSrc }),
    ...(workerSrc !== undefined && { workerSrc }),
    ...(manifestSrc !== undefined && { manifestSrc }),
    ...(frameAncestors !== undefined && { frameAncestors }),
    ...(baseUri !== undefined && { baseUri }),
    ...(formAction !== undefined && { formAction }),
    ...(reportUri !== undefined && { reportUri }),
    nonce: checks.boolean(`${name}.nonce`, value.nonce) ?? false,
    styleNonce: checks.boolean(`${name}.styleNonce`, value.styleNonce) ?? false,
    upgradeInsecureRequests:
      checks.boolean(`${name}.upgradeInsecureRequests`, value.upgradeInsecureRequests) ?? false,
    reportOnly: checks.boolean(`${name}.reportOnly`, value.reportOnly) ?? false,
  };
}

function readStrictTransportSecurity(
  value: StrictTransportSecurityOptions | false | undefined,
): StrictTransportSecurityOptions | false | undefined {
  if (value === false || value === undefined) return value;
  const name = 'headers.strictTransportSecurity';
  checks.required.object(name, value);
  const maxAge = checks.number(`${name}.maxAge`, value.maxAge, { integer: true, min: 0 });
  const includeSubDomains = checks.boolean(`${name}.includeSubDomains`, value.includeSubDomains);
  const preload = checks.boolean(`${name}.preload`, value.preload);
  return {
    ...(maxAge !== undefined && { maxAge }),
    ...(includeSubDomains !== undefined && { includeSubDomains }),
    ...(preload !== undefined && { preload }),
  };
}

function readReferrerPolicy(value: string | false | undefined): string | false | undefined {
  if (value === false || value === undefined) return value;
  const text = checks.required.text('headers.referrerPolicy', value);
  // White space around the commas is part of the list syntax; each policy is
  // sent as given.
  for (const [index, token] of text.split(',').entries()) {
    checks.oneOf(`headers.referrerPolicy[${index}]`, token.trim(), REFERRER_POLICIES);
  }
  return text;
}

/**
 * Reads the security-headers options. A wrong value throws here, when the
 * middleware is built; with `enabled: false` nothing else is read.
 *
 * @param options - The security-headers configuration
 * @returns The same options with every member checked
 * @throws {TypeError} When an option is not of its documented form
 * @throws {RangeError} When the HSTS `maxAge` is not a whole number of at least 0
 * @since 0.15.0
 */
export function readSecurityHeadersOptions(
  options: SecurityHeadersOptions,
): SecurityHeadersOptions {
  checks.required.object('headers', options);
  const enabled = checks.boolean('headers.enabled', options.enabled) ?? true;
  if (!enabled) return { enabled: false };

  const contentSecurityPolicy = readContentSecurityPolicy(options.contentSecurityPolicy);
  const strictTransportSecurity = readStrictTransportSecurity(options.strictTransportSecurity);
  const referrerPolicy = readReferrerPolicy(options.referrerPolicy);
  const permissionsPolicy =
    options.permissionsPolicy === false || options.permissionsPolicy === undefined
      ? options.permissionsPolicy
      : checks.text('headers.permissionsPolicy', options.permissionsPolicy);
  const xFrameOptions = wordInEitherCase(
    'headers.xFrameOptions',
    options.xFrameOptions,
    X_FRAME_OPTIONS,
  );
  const xContentTypeOptions = wordInEitherCase(
    'headers.xContentTypeOptions',
    options.xContentTypeOptions,
    X_CONTENT_TYPE_OPTIONS,
  );
  const crossOriginOpenerPolicy = policyOrFalse(
    'headers.crossOriginOpenerPolicy',
    options.crossOriginOpenerPolicy,
    CROSS_ORIGIN_OPENER_POLICIES,
  );
  const crossOriginEmbedderPolicy = policyOrFalse(
    'headers.crossOriginEmbedderPolicy',
    options.crossOriginEmbedderPolicy,
    CROSS_ORIGIN_EMBEDDER_POLICIES,
  );
  const crossOriginResourcePolicy = wordOrFalse(
    'headers.crossOriginResourcePolicy',
    options.crossOriginResourcePolicy,
    CROSS_ORIGIN_RESOURCE_POLICIES,
  );

  return {
    enabled: true,
    ...(contentSecurityPolicy !== undefined && { contentSecurityPolicy }),
    ...(strictTransportSecurity !== undefined && { strictTransportSecurity }),
    ...(referrerPolicy !== undefined && { referrerPolicy }),
    ...(permissionsPolicy !== undefined && { permissionsPolicy }),
    ...(xFrameOptions !== undefined && { xFrameOptions }),
    ...(xContentTypeOptions !== undefined && { xContentTypeOptions }),
    ...(crossOriginOpenerPolicy !== undefined && { crossOriginOpenerPolicy }),
    ...(crossOriginEmbedderPolicy !== undefined && { crossOriginEmbedderPolicy }),
    ...(crossOriginResourcePolicy !== undefined && { crossOriginResourcePolicy }),
  };
}
