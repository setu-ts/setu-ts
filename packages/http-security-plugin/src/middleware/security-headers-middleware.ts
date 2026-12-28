/**
 * Security headers middleware factory.
 *
 * Sets security response headers before calling next(), so they persist
 * through handler execution and any downstream short-circuits.
 *
 * @module
 */
import type {
  CspNonceSlot,
  IRequestContext,
  IRuntimeServices,
  MiddlewareFunction,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  CSP_NONCE_STATE_KEY,
  markPerVisitorResponse,
  PRIVATE_NO_STORE,
} from '@setu-ts/common';
import { readSecurityHeadersOptions } from './option-values.ts';

/**
 * Options for Content-Security-Policy header. Each directive and the report
 * URI is clean text; each flag is a boolean.
 */
export interface ContentSecurityPolicyOptions {
  /** Default source directive. */
  readonly defaultSrc?: string;
  /**
   * Script source directive. With {@linkcode ContentSecurityPolicyOptions.nonce}
   * the request's `'nonce-…'` is appended to it. WebAssembly compilation needs
   * `'wasm-unsafe-eval'` here.
   */
  readonly scriptSrc?: string;
  /**
   * Style source directive. With {@linkcode ContentSecurityPolicyOptions.styleNonce}
   * the request's `'nonce-…'` is appended to it.
   */
  readonly styleSrc?: string;
  /** Image source directive. */
  readonly imgSrc?: string;
  /** Connect source directive. */
  readonly connectSrc?: string;
  /** Font source directive. */
  readonly fontSrc?: string;
  /** Object source directive. */
  readonly objectSrc?: string;
  /** Media source directive. */
  readonly mediaSrc?: string;
  /** Frame source directive. */
  readonly frameSrc?: string;
  /**
   * Worker source directive. Without it, workers fall back to `script-src`;
   * under `'strict-dynamic'` Chromium starts a worker that a nonced script
   * creates, but setting this names the allowed sources for every browser.
   * @since 0.14.0
   */
  readonly workerSrc?: string;
  /** Manifest source directive. @since 0.14.0 */
  readonly manifestSrc?: string;
  /** Which origins may frame the page (`'none'` refuses all). @since 0.14.0 */
  readonly frameAncestors?: string;
  /** Allowed `<base href>` values. @since 0.14.0 */
  readonly baseUri?: string;
  /** Allowed form submission targets. @since 0.14.0 */
  readonly formAction?: string;
  /**
   * Emit `upgrade-insecure-requests`. Browsers ignore it in a report-only
   * policy, so it takes effect only when the policy is enforced. A boolean.
   * @since 0.14.0
   */
  readonly upgradeInsecureRequests?: boolean;
  /**
   * Generate a nonce per request (16 random bytes, base64) and append
   * `'nonce-<value>'` to `script-src`. Requires `scriptSrc`. Read it with
   * `cspNonceOf(ctx)` from `@setu-ts/common`; a response that reads it is sent
   * `Cache-Control: private, no-store`. A boolean.
   * @since 0.14.0
   */
  readonly nonce?: boolean;
  /**
   * Also append the nonce to `style-src`. Requires `nonce` and `styleSrc`. A
   * nonce in `style-src` makes browsers ignore `'unsafe-inline'` there, which
   * blocks the `style` attributes React components write. A boolean.
   * @since 0.14.0
   */
  readonly styleNonce?: boolean;
  /**
   * Send `Content-Security-Policy-Report-Only` instead: violations are
   * reported (console, `report-uri`) and nothing is blocked. A boolean.
   * @since 0.14.0
   */
  readonly reportOnly?: boolean;
  /** Report URI for CSP violations. */
  readonly reportUri?: string;
}

/** Options for Strict-Transport-Security header. */
export interface StrictTransportSecurityOptions {
  /** Max age in seconds. Default: 31536000 (1 year). A whole number of at least 0. */
  readonly maxAge?: number;
  /** Include subdomains. Default: true. A boolean. */
  readonly includeSubDomains?: boolean;
  /** Preload directive. A boolean. */
  readonly preload?: boolean;
}

/** Options for security headers middleware. */
export interface SecurityHeadersOptions {
  /** Enable/disable all security headers. Defaults to `true`. A boolean. */
  readonly enabled?: boolean;
  /**
   * Content-Security-Policy configuration.
   * Set to `false` to omit entirely.
   * `undefined` keeps the default (no CSP by default since it breaks apps).
   */
  readonly contentSecurityPolicy?: ContentSecurityPolicyOptions | false;
  /**
   * Strict-Transport-Security configuration.
   * Set to `false` to omit. `undefined` uses defaults.
   */
  readonly strictTransportSecurity?: StrictTransportSecurityOptions | false;
  /**
   * X-Frame-Options value: `DENY` or `SAMEORIGIN`, in either case, sent as given.
   * Set to `false` to omit. `undefined` uses default (`DENY`).
   */
  readonly xFrameOptions?: string | false;
  /**
   * X-Content-Type-Options value: `nosniff`.
   * Set to `false` to omit. `undefined` uses default (`nosniff`).
   */
  readonly xContentTypeOptions?: string | false;
  /**
   * Referrer-Policy value: one or more of `no-referrer`,
   * `no-referrer-when-downgrade`, `origin`, `origin-when-cross-origin`,
   * `same-origin`, `strict-origin`, `strict-origin-when-cross-origin` and
   * `unsafe-url`, separated by commas; white space around a comma is allowed
   * and the text is sent as given.
   * Set to `false` to omit. `undefined` uses default (`no-referrer`).
   */
  readonly referrerPolicy?: string | false;
  /**
   * Permissions-Policy value: clean text.
   * Set to `false` to omit. `undefined` uses default (none by default).
   */
  readonly permissionsPolicy?: string | false;
  /**
   * Cross-Origin-Opener-Policy value: `unsafe-none`,
   * `same-origin-allow-popups`, `same-origin` or `noopener-allow-popups`,
   * with or without a `report-to` parameter. Set to `false` to omit. `undefined` uses
   * the default `same-origin-allow-popups`: a cross-origin opener loses its
   * handle on this window. A popup that leaves for another origin and comes
   * back to a page of this app (a sign-in or payment callback) loses
   * `window.opener` there unless that route sets `unsafe-none` itself.
   * `crossOriginIsolated` (threaded WebAssembly) needs `'same-origin'` here
   * plus {@linkcode SecurityHeadersOptions.crossOriginEmbedderPolicy}.
   * @since 0.14.0
   */
  readonly crossOriginOpenerPolicy?: string | false;
  /**
   * Cross-Origin-Embedder-Policy value: `unsafe-none`, `require-corp` or
   * `credentialless`, with or without a `report-to` parameter.
   * No default.
   * @since 0.14.0
   */
  readonly crossOriginEmbedderPolicy?: string | false;
  /**
   * Cross-Origin-Resource-Policy value: `same-origin`, `same-site` or
   * `cross-origin`. No default: `same-origin` stops other origins embedding
   * this app's images and fonts.
   * @since 0.14.0
   */
  readonly crossOriginResourcePolicy?: string | false;
}

/** Default header values applied when options are omitted. */
const DEFAULTS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'cross-origin-opener-policy': 'same-origin-allow-popups',
};

/** Random bytes in one nonce: 128 bits, the CSP Level 3 recommendation. */
const NONCE_BYTES = 16;

/** The per-request part of a CSP: literal segments with a nonce between each pair. */
interface NoncePolicy {
  readonly headerName: string;
  readonly segments: readonly string[];
}

/**
 * Security headers middleware factory.
 *
 * Static headers are built once into one frozen record. A CSP with `nonce`
 * is assembled per request from precomputed segments around a fresh nonce,
 * which is published under `CSP_NONCE_STATE_KEY` for `cspNonceOf(ctx)`. After
 * the handler, a response that read the nonce is set `Cache-Control: private,
 * no-store`, overriding any `public` the handler chose: a stored page would
 * hand every later visitor the same nonce.
 *
 * @param options - Security headers configuration
 * @returns A middleware function that sets security headers
 * @throws {RangeError} When `nonce` is set without `scriptSrc`, or `styleNonce`
 *   without `nonce` or `styleSrc`, when a configured value contains a control character
 *   other than TAB (a line break, NUL, DEL or another C0 control) or a character above U+00FF,
 *   or when the HSTS `maxAge` is not a whole number of at least 0
 * @throws {TypeError} When a boolean option is not a boolean, when a directive or
 *   policy text is not clean text, or when a header option is not `false` or one
 *   of its values
 *
 * Nothing is checked with `enabled: false`.
 */
export function securityHeadersMiddleware(
  options: SecurityHeadersOptions = {},
): MiddlewareFunction {
  const settings = readSecurityHeadersOptions(options);

  if (!settings.enabled) {
    return (_ctx, next) => next();
  }

  const csp = settings.contentSecurityPolicy;
  const noncePolicy =
    csp !== false && csp !== undefined && csp.nonce === true ? buildNoncePolicy(csp) : undefined;
  if (csp !== false && csp !== undefined && csp.nonce !== true && csp.styleNonce === true) {
    throw new RangeError('contentSecurityPolicy.styleNonce requires contentSecurityPolicy.nonce');
  }

  // One frozen record, the same object on every request: the kernel validates
  // it once and copies it into each response in one step (`setHeaders`).
  const headerList = buildHeaders(settings, noncePolicy);
  for (const [name, value] of headerList) assertHeaderValue(name, value);
  if (noncePolicy !== undefined) {
    assertHeaderValue(noncePolicy.headerName, noncePolicy.segments.join(''));
  }
  const headersToSet = Object.freeze(Object.fromEntries(headerList));

  if (noncePolicy === undefined) {
    return async (ctx: IRequestContext, next: () => Promise<void>): Promise<void> => {
      ctx.response.setHeaders(headersToSet);
      await next();
    };
  }

  // Resolved from the request's registry on the first request and kept, so the
  // plugin and a directly constructed middleware share one mechanism.
  let randomBytes: ((length: number) => Uint8Array) | undefined;

  return async (ctx: IRequestContext, next: () => Promise<void>): Promise<void> => {
    randomBytes ??= resolveRandomBytes(ctx);
    const value = toBase64(randomBytes(NONCE_BYTES));
    const slot: CspNonceSlot = { value, read: false };
    ctx.state.set(CSP_NONCE_STATE_KEY, slot);
    ctx.response.setHeaders(headersToSet);
    ctx.response.header(noncePolicy.headerName, noncePolicy.segments.join(value));
    await next();
    if (slot.read && ctx.response.snapshot().headers.get('cache-control') !== PRIVATE_NO_STORE) {
      markPerVisitorResponse(ctx);
    }
  };
}

/**
 * Refuses a configured header value a response could not carry: a control
 * character other than TAB, or a character above U+00FF, would otherwise fail
 * every request with a 500 on the listener (Node's `ERR_INVALID_CHAR`) instead
 * of failing here. This is the set Node's header validator refuses.
 *
 * @param name - The header name, for the message
 * @param value - The built value
 * @throws {RangeError} When the value holds a C0 control other than TAB, or DEL,
 *   or a character above U+00FF
 */
function assertHeaderValue(name: string, value: string): void {
  // C0 controls except TAB (0x09), and DEL: CR/LF would split the header, and
  // every one of them is refused by the listener on every response.
  // eslint-disable-next-line no-control-regex -- control characters are what it refuses
  if (/[\0-\x08\x0a-\x1f\x7f]/.test(value)) {
    throw new RangeError(
      `${name} contains a control character (a line break, NUL, DEL or another C0 control); check the security header options`,
    );
  }
  // A header value is a byte string: a character above U+00FF (an IDN host, a
  // pasted U+2028) would fail every response, so refuse it here instead.
  if (/[\u0100-\uffff]/.test(value)) {
    throw new RangeError(
      `${name} contains a character outside ISO-8859-1; write non-ASCII hosts in their punycode form`,
    );
  }
}

/**
 * Resolves the runtime's random source from the request's service registry.
 *
 * @param ctx - The request context
 * @returns The random byte source
 */
function resolveRandomBytes(ctx: IRequestContext): (length: number) => Uint8Array {
  const runtime = ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
  return (length) => runtime.randomBytes(length);
}

/**
 * Base64-encodes bytes with the web-standard `btoa`.
 *
 * @param bytes - The bytes
 * @returns The base64 text
 */
function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * Builds the static header list. A nonce-bearing CSP is left out: it is set
 * per request.
 *
 * @param options - The middleware options
 * @param noncePolicy - The per-request CSP, when a nonce is configured
 * @returns Header name/value pairs
 */
function buildHeaders(
  options: SecurityHeadersOptions,
  noncePolicy: NoncePolicy | undefined,
): Array<[string, string]> {
  const headers: Array<[string, string]> = [];

  // X-Content-Type-Options (default: nosniff)
  pushWithDefault(
    headers,
    'X-Content-Type-Options',
    options.xContentTypeOptions,
    'x-content-type-options',
  );

  // X-Frame-Options (default: DENY)
  pushWithDefault(headers, 'X-Frame-Options', options.xFrameOptions, 'x-frame-options');

  // Referrer-Policy (default: no-referrer)
  pushWithDefault(headers, 'Referrer-Policy', options.referrerPolicy, 'referrer-policy');

  // Strict-Transport-Security (default: max-age=31536000; includeSubDomains)
  const hsts = options.strictTransportSecurity;
  if (hsts === false) {
    // explicitly omitted
  } else if (hsts === undefined) {
    // Use default
    headers.push(['Strict-Transport-Security', DEFAULTS['strict-transport-security']]);
  } else {
    // Build from options
    const maxAge = hsts.maxAge ?? 31536000;
    const parts = [`max-age=${maxAge}`];
    if (hsts.includeSubDomains !== false) {
      parts.push('includeSubDomains');
    }
    if (hsts.preload) {
      parts.push('preload');
    }
    headers.push(['Strict-Transport-Security', parts.join('; ')]);
  }

  // Content-Security-Policy (no default — only when explicitly configured)
  const csp = options.contentSecurityPolicy;
  if (csp !== false && csp !== undefined && noncePolicy === undefined) {
    const cspValue = buildCspValue(csp, undefined);
    if (cspValue) {
      headers.push([cspHeaderName(csp), cspValue]);
    }
  }

  // Permissions-Policy (no default — only when explicitly configured)
  const pp = options.permissionsPolicy;
  if (pp !== false && pp !== undefined) {
    headers.push(['Permissions-Policy', pp]);
  }

  // Cross-origin isolation (COOP defaults to same-origin-allow-popups)
  pushWithDefault(
    headers,
    'Cross-Origin-Opener-Policy',
    options.crossOriginOpenerPolicy,
    'cross-origin-opener-policy',
  );
  pushIfSet(headers, 'Cross-Origin-Embedder-Policy', options.crossOriginEmbedderPolicy);
  pushIfSet(headers, 'Cross-Origin-Resource-Policy', options.crossOriginResourcePolicy);

  return headers;
}

/**
 * Pushes a header that has a default: `false` omits it, `undefined` sends the
 * default, a string sends the string.
 */
function pushWithDefault(
  headers: Array<[string, string]>,
  name: string,
  value: string | false | undefined,
  defaultKey: string,
): void {
  if (value === false) return;
  headers.push([name, value ?? DEFAULTS[defaultKey]]);
}

/** Pushes a header that has no default: only a string sends it. */
function pushIfSet(
  headers: Array<[string, string]>,
  name: string,
  value: string | false | undefined,
): void {
  if (typeof value === 'string') headers.push([name, value]);
}

/** The header a policy is sent under. */
function cspHeaderName(options: ContentSecurityPolicyOptions): string {
  return options.reportOnly === true
    ? 'Content-Security-Policy-Report-Only'
    : 'Content-Security-Policy';
}

/** Marker the policy is built around, then split on, so each nonce site is a seam. */
const NONCE_MARKER = '\u0000nonce\u0000';

/**
 * Builds the per-request policy: the full CSP text with each nonce site as a
 * seam between literal segments, so a request costs one join.
 *
 * @param options - The CSP options, with `nonce: true`
 * @returns The header name and the literal segments
 * @throws {RangeError} When `scriptSrc` is missing, or `styleNonce` lacks `styleSrc`
 */
function buildNoncePolicy(options: ContentSecurityPolicyOptions): NoncePolicy {
  if (options.scriptSrc === undefined) {
    throw new RangeError(
      'contentSecurityPolicy.nonce requires contentSecurityPolicy.scriptSrc: a nonce no ' +
        'directive names protects nothing',
    );
  }
  if (options.styleNonce === true && options.styleSrc === undefined) {
    throw new RangeError(
      'contentSecurityPolicy.styleNonce requires contentSecurityPolicy.styleSrc',
    );
  }
  return {
    headerName: cspHeaderName(options),
    segments: buildCspValue(options, `'nonce-${NONCE_MARKER}'`).split(NONCE_MARKER),
  };
}

/**
 * Builds the policy text.
 *
 * @param options - The CSP options
 * @param nonceSource - The `'nonce-…'` source to append to `script-src` (and
 *   to `style-src` with `styleNonce`), or `undefined`
 * @returns The directives joined by `; `
 */
function buildCspValue(
  options: ContentSecurityPolicyOptions,
  nonceSource: string | undefined,
): string {
  const directives: string[] = [];

  const map: ReadonlyArray<readonly [string, keyof ContentSecurityPolicyOptions]> = [
    ['default-src', 'defaultSrc'],
    ['script-src', 'scriptSrc'],
    ['style-src', 'styleSrc'],
    ['img-src', 'imgSrc'],
    ['connect-src', 'connectSrc'],
    ['font-src', 'fontSrc'],
    ['object-src', 'objectSrc'],
    ['media-src', 'mediaSrc'],
    ['frame-src', 'frameSrc'],
    ['worker-src', 'workerSrc'],
    ['manifest-src', 'manifestSrc'],
    ['frame-ancestors', 'frameAncestors'],
    ['base-uri', 'baseUri'],
    ['form-action', 'formAction'],
  ];

  for (const [directive, key] of map) {
    const value = options[key];
    if (typeof value !== 'string') continue;
    const withNonce =
      nonceSource !== undefined &&
      (directive === 'script-src' || (directive === 'style-src' && options.styleNonce === true));
    directives.push(withNonce ? `${directive} ${value} ${nonceSource}` : `${directive} ${value}`);
  }

  if (options.upgradeInsecureRequests === true) {
    directives.push('upgrade-insecure-requests');
  }

  if (options.reportUri !== undefined) {
    directives.push(`report-uri ${options.reportUri}`);
  }

  return directives.join('; ');
}
