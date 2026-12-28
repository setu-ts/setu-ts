/**
 * The locale resolution middleware.
 *
 * Resolves the request's locale from the query parameter, the cookie,
 * `Accept-Language`, a tenant default, then the default locale — matching
 * every candidate against the supported set only — and writes it to
 * `ctx.request.locale`. It appends `Vary` before the handler runs and writes
 * `Content-Language` after it returns.
 *
 * @module
 * @since 0.9.0
 */
import type {
  ILogger,
  IRequestContext,
  MiddlewareFunction,
  NextFunction,
  PathPattern,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  createPathMatcher,
  describeValueKind,
  isPromiseLike,
  parseCookie,
  replaceLocale,
  guardLogger,
} from '@setu-ts/common';

import { validateSupportedLocales } from '../catalogue/validate.ts';
import { negotiateLocale, parseAcceptLanguage } from '../format/negotiate.ts';
import type { LocaleMiddlewareOptions } from '../interfaces/index.ts';
import { checks, readMiddlewareSettings } from '../options.ts';

/**
 * The operational paths skipped by default: a probe carries no language
 * preference, so resolving one is wasted work. The same six the tenancy
 * middleware skips.
 */
export const DEFAULT_EXCLUDED_PATHS: readonly PathPattern[] = Object.freeze([
  '/live',
  '/ready',
  '/health',
  '/metrics',
  '/openapi.json',
  '/docs',
]);

/** Default query parameter name. */
const DEFAULT_QUERY = 'locale';

/** Default cookie name. */
const DEFAULT_COOKIE = 'setu_locale';

/**
 * Creates the locale resolution middleware.
 *
 * Register it globally (the plugin does, at priority 45) or per route group
 * when the plugin's own registration is disabled. On every path it does not
 * exclude it:
 *
 * 1. appends `Vary: Accept-Language` — plus `Cookie` while the cookie source is
 *    enabled — before `next()`, unconditionally, because the response varies
 *    by those headers whether or not they won this time;
 * 2. writes the resolved tag through `replaceLocale`;
 * 3. after `next()` resolves, sets `Content-Language` from the FINAL
 *    `ctx.request.locale`, unless the response already carries one or the
 *    final value is not a supported tag. A rejection from `next()` propagates
 *    with no `Content-Language` written.
 *
 * @param options - The supported locales and the resolution sources
 * @returns The middleware
 * @throws {TypeError | RangeError} If `supportedLocales` or another option is invalid
 * @example
 * ```typescript
 * app.middleware.add(localeMiddleware({ supportedLocales: ['en', 'de'] }), { priority: 45 });
 * ```
 * @since 0.9.0
 */
export function localeMiddleware(options: LocaleMiddlewareOptions): MiddlewareFunction {
  const checked = checks.required.object('options', options);
  const supported = validateSupportedLocales(checked.supportedLocales);
  const supportedSet: ReadonlySet<string> = new Set(supported);
  const defaultTag = supported[0];
  const settings = readMiddlewareSettings(checked, '');
  const queryName = settings.query === undefined ? DEFAULT_QUERY : settings.query;
  const cookieName = settings.cookie === undefined ? DEFAULT_COOKIE : settings.cookie;
  const tenantLocale = checks.func('tenantLocale', checked.tenantLocale);
  const isExcluded = createPathMatcher(settings.exclude ?? DEFAULT_EXCLUDED_PATHS);
  const vary = cookieName === false ? 'Accept-Language' : 'Accept-Language, Cookie';
  let tenantLocaleWarned = false;

  /** Matches a `tenantLocale` answer, warning once for any answer that is not a tag or none. */
  function tenantMatch(ctx: IRequestContext, answer: unknown): string | undefined {
    if (answer === undefined || answer === null) {
      return undefined;
    }
    if (typeof answer === 'string' && answer.trim() !== '') {
      return negotiateLocale([answer], supported);
    }
    if (!tenantLocaleWarned && ctx.services.has(CAPABILITIES.LOGGER)) {
      tenantLocaleWarned = true;
      guardLogger(ctx.services.get<ILogger>(CAPABILITIES.LOGGER)).warn(
        `localization-plugin: 'tenantLocale' must return a non-blank string; ` +
          `received ${describeValueKind(answer)}. Using the default locale.`,
      );
    }
    return undefined;
  }

  const resolve = (ctx: IRequestContext): string | Promise<string> => {
    if (queryName !== false) {
      const value = ctx.query[queryName];
      const matched = value === undefined ? undefined : negotiateLocale([value], supported);
      if (matched !== undefined) {
        return matched;
      }
    }
    if (cookieName !== false) {
      const value = parseCookie(ctx.request.headers.get('cookie'))[cookieName];
      const matched = value === undefined ? undefined : negotiateLocale([value], supported);
      if (matched !== undefined) {
        return matched;
      }
    }
    const header = parseAcceptLanguage(ctx.request.headers.get('accept-language'));
    const fromHeader = negotiateLocale(header.preferred, supported, header.excluded);
    if (fromHeader !== undefined) {
      return fromHeader;
    }
    const tenant = ctx.request.tenant;
    if (tenantLocale !== undefined && tenant !== undefined) {
      const answer = tenantLocale(tenant);
      if (isPromiseLike(answer)) {
        return Promise.resolve(answer).then((settled) => tenantMatch(ctx, settled) ?? defaultTag);
      }
      return tenantMatch(ctx, answer) ?? defaultTag;
    }
    return defaultTag;
  };

  return async (ctx: IRequestContext, next: NextFunction): Promise<void> => {
    if (isExcluded(ctx.request.path)) {
      await next();
      return;
    }
    ctx.response.appendHeader('Vary', vary);
    const pending = resolve(ctx);
    replaceLocale(ctx.request, isPromiseLike(pending) ? await pending : pending);
    await next();
    const final = ctx.request.locale;
    // Only a supported tag is written: an application can `replaceLocale` any
    // string, and a header value must never carry text nobody configured.
    if (
      final !== undefined &&
      supportedSet.has(final) &&
      !ctx.response.snapshot().headers.has('content-language')
    ) {
      ctx.response.header('Content-Language', final);
    }
  };
}
