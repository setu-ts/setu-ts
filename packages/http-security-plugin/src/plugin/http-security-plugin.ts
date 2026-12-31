/**
 * HttpSecurityPlugin factory.
 *
 * Registers CORS, security headers, CSRF, request-size, and IP-security
 * middleware as global middleware on the kernel pipeline. Middleware-only —
 * no capability token, no service.
 *
 * @module
 */
import type { IPlugin, IPluginContext } from '@setu-ts/common';
import { optionChecks, PLUGIN_PRIORITY } from '@setu-ts/common';
import type { CorsOptions } from '../middleware/cors-middleware.ts';
import { corsMiddleware } from '../middleware/cors-middleware.ts';
import type { SecurityHeadersOptions } from '../middleware/security-headers-middleware.ts';
import { securityHeadersMiddleware } from '../middleware/security-headers-middleware.ts';
import type { CsrfOptions } from '../middleware/csrf-middleware.ts';
import { csrfMiddleware } from '../middleware/csrf-middleware.ts';
import type { RequestSizeOptions } from '../middleware/request-size-middleware.ts';
import { requestSizeMiddleware } from '../middleware/request-size-middleware.ts';
import type { IpSecurityOptions } from '../middleware/ip-security-middleware.ts';
import { ipSecurityMiddleware } from '../middleware/ip-security-middleware.ts';
import { VERSION } from '../version.ts';

const checks = optionChecks('http-security-plugin');

/**
 * Middleware execution priorities for each concern.
 *
 * Security headers (10) and CORS (38) set their headers before `next()` and run before every
 * refusal downstream, so a request-size 400 or 413 carries them like any other response. CORS runs
 * after IP resolution (35), because an origin matcher may read the client address or public
 * origin, and before tenant resolution (40), so a preflight (which carries no tenant header) is
 * answered and a tenant refusal carries the CORS headers. An origin matcher runs before the tenant
 * (40), the locale (45) and the request logger (100).
 */
const MIDDLEWARE_PRIORITY = {
  SECURITY_HEADERS: 10,
  IP_SECURITY: 35,
  CORS: 38,
  REQUEST_SIZE: 180,
  CSRF: 270,
} as const;

/**
 * Options for HttpSecurityPlugin. Each block holds the options of one
 * middleware, checked when the plugin is constructed; see the middleware each
 * block configures for the values it takes.
 */
export interface HttpSecurityPluginOptions {
  /** CORS configuration. Presence enables CORS; absent means inactive. */
  readonly cors?: CorsOptions;
  /**
   * Security headers configuration. Omitted → default secure header set.
   * `{ enabled: false }` → off. Sub-fields override individual headers.
   */
  readonly headers?: SecurityHeadersOptions;
  /** CSRF configuration. Presence enables CSRF; absent means inactive. */
  readonly csrf?: CsrfOptions;
  /** Request-size configuration. Presence enables size limiting; absent means inactive. */
  readonly requestSize?: RequestSizeOptions;
  /** IP security configuration. Presence enables IP resolution; absent means inactive. */
  readonly ipSecurity?: IpSecurityOptions;
}

/**
 * HttpSecurityPlugin factory.
 *
 * Creates a middleware-only plugin that registers security concerns:
 * - Security headers (ON by default)
 * - CORS (opt-in via `cors` option block)
 * - CSRF (opt-in via `csrf` option block)
 * - Request-size (opt-in via `requestSize` option block)
 * - IP security (opt-in via `ipSecurity` option block)
 *
 * Every middleware is built when the plugin is constructed, so a wrong option
 * throws before anything is registered.
 *
 * @param options - Plugin configuration options
 * @returns A configured IPlugin instance
 * @throws {TypeError} When an option is not of its documented form
 * @throws {RangeError} When a whole-number option is out of its range or,
 *   unless `headers.enabled` is `false`, when `headers.contentSecurityPolicy`
 *   sets `nonce` without `scriptSrc`, or `styleNonce` without `nonce` or
 *   `styleSrc`, or a header option contains a control character other than TAB
 *   or a character above U+00FF
 *
 * @example
 * ```typescript
 * app.register(HttpSecurityPlugin({
 *   cors: { origin: 'https://example.com', credentials: true },
 *   csrf: { trustedOrigins: ['https://example.com'] },
 * }));
 * ```
 */
export function HttpSecurityPlugin(options: HttpSecurityPluginOptions = {}): IPlugin {
  checks.required.object('options', options);
  // Security headers: ON by default (even when `headers` is omitted). Every
  // middleware is built here, not in register(), so a wrong option fails when
  // the plugin is constructed.
  const securityHeaders = securityHeadersMiddleware(
    options.headers === undefined ? {} : options.headers,
  );
  const cors = options.cors === undefined ? undefined : corsMiddleware(options.cors);
  const csrf = options.csrf === undefined ? undefined : csrfMiddleware(options.csrf);
  const requestSize =
    options.requestSize === undefined ? undefined : requestSizeMiddleware(options.requestSize);
  const ipSecurity =
    options.ipSecurity === undefined ? undefined : ipSecurityMiddleware(options.ipSecurity);

  return {
    name: 'http-security-plugin',
    version: VERSION,
    priority: PLUGIN_PRIORITY.NORMAL,

    register(ctx: IPluginContext): void {
      ctx.middleware.add(securityHeaders, {
        priority: MIDDLEWARE_PRIORITY.SECURITY_HEADERS,
        name: 'SecurityHeadersMiddleware',
      });

      // CORS: opt-in (only when `cors` option block is present)
      if (cors !== undefined) {
        ctx.middleware.add(cors, {
          priority: MIDDLEWARE_PRIORITY.CORS,
          name: 'CorsMiddleware',
        });
      }

      // CSRF: opt-in (only when `csrf` option block is present)
      if (csrf !== undefined) {
        ctx.middleware.add(csrf, {
          priority: MIDDLEWARE_PRIORITY.CSRF,
          name: 'CsrfMiddleware',
        });
      }

      // Request-size: opt-in (only when `requestSize` option block is present)
      if (requestSize !== undefined) {
        ctx.middleware.add(requestSize, {
          priority: MIDDLEWARE_PRIORITY.REQUEST_SIZE,
          name: 'RequestSizeMiddleware',
        });
      }

      // IP security: opt-in (only when `ipSecurity` option block is present)
      if (ipSecurity !== undefined) {
        ctx.middleware.add(ipSecurity, {
          priority: MIDDLEWARE_PRIORITY.IP_SECURITY,
          name: 'IpSecurityMiddleware',
        });
      }
    },
  };
}
