/**
 * Session-backed form-CSRF middleware.
 *
 * This is the synchronizer-token strategy, and it is a different mechanism from
 * `http-security-plugin`'s stateless Origin/Referer check rather than the same
 * feature configured differently. A progressive-enhancement `<Form>` post can
 * carry a hidden field but cannot set a custom header, so it can satisfy this
 * and not that; running both is the intended arrangement.
 *
 * @module
 */
import type {
  HandlerResult,
  ICsrfTokenAccess,
  ILogger,
  IRequestContext,
  ISession,
  MiddlewareFunction,
  NextFunction,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  CSRF_TOKEN_ACCESS_STATE_KEY,
  formEncodingOf,
  isPageNavigation,
  pageDataRequestOf,
  respondWithError,
  guardLogger,
} from '@setu-ts/common';

import { CsrfTokenMismatchError } from '../errors.ts';
import type { CsrfFormOptions } from '../options.ts';
import { resolveCsrfConfig } from '../options.ts';
import { CSRF_CONFIG_STATE_KEY, getCsrfToken } from '../csrf/token.ts';
import { getSession } from '../services/get-session.ts';
import { Session } from '../services/session.ts';
import type { PublishedCsrfConfig } from '../csrf/token.ts';
import { applyCsrfExemption } from '../csrf/exclude.ts';
import { verifyWithConfig } from '../csrf/verify.ts';

/** Status returned when verification fails. */
const FORBIDDEN = 403;

/** A base for parsing a path as a URL. */
const URL_BASE = 'http://localhost';

/** Makes the browser load the target with `GET`, whatever method sent the form. */
const SEE_OTHER = 303;

/** Whether the request restored no session, or authentication replaced it in this request. */
function sessionNotRestored(session: ISession): boolean {
  return session.isNew || (session instanceof Session && session.wasRegenerated);
}

/**
 * Whether the session the form was rendered in is over: the request restored
 * none, authentication ended it in this request, or the restored session holds
 * no application data (only reserved keys such as a form token).
 */
function sessionEnded(session: ISession): boolean {
  return (
    sessionNotRestored(session) || (session instanceof Session && !session.holdsApplicationData)
  );
}

/** Whether a browser sent a form, itself or through React Router's client. */
function isBrowserForm(ctx: IRequestContext): boolean {
  if (pageDataRequestOf(ctx) !== undefined) return true;
  const { headers } = ctx.request;
  // Some HTTP clients name `text/html` in `Accept` by default, so the body decides too.
  return isPageNavigation(headers) && formEncodingOf(headers.get('content-type')) !== undefined;
}

/** Says why a sign-in form may reload forever. A failing logger never breaks the answer. */
function warnAboutSignInForm(ctx: IRequestContext): void {
  try {
    if (!ctx.services.has(CAPABILITIES.LOGGER)) return;
    guardLogger(ctx.services.get<ILogger>(CAPABILITIES.LOGGER)).warn(
      'session-plugin: a sign-in form arrived without a session and was reloaded',
      {
        hint:
          'If signing in never works, the browser keeps no session cookie: it may block ' +
          'cookies, or the site is on plain HTTP while cookie.secure is true.',
      },
    );
  } catch {
    // The redirect matters more than the log line.
  }
}

/** Whether the refused form was sent to the sign-in page itself. */
function isSignInForm(ctx: IRequestContext, signInPage: string): boolean {
  const { pathname } = new URL(pageDataRequestOf(ctx)?.path ?? ctx.request.url, URL_BASE);
  return pathname === new URL(signInPage, URL_BASE).pathname;
}

/**
 * Builds the form-CSRF middleware.
 *
 * Registered by the plugin at priority 325 when the `csrf` option is present:
 * after the session loads at 260, after the cheap stateless Origin/Referer check
 * at 270, and after authentication at 300 — the bearer exemption reads the
 * credential source recorded and the session parked at 260, so a forged post is
 * rejected before the handler and a bearer request is exempt only when a
 * header-credential strategy authenticated it and it restored no session (the
 * session is new).
 *
 * On failure it answers `403`, or `303` to `signInPage` when the browser sent a
 * form after its session ended or while it holds no application data, and does
 * **not** call `next()`, so neither downstream middleware nor the handler runs.
 *
 * @param options - CSRF options; the plugin passes its own `csrf` block through
 * @returns The middleware function
 * @example
 * ```typescript
 * // Registered automatically:
 * SessionPlugin({ secret, csrf: {} });
 * // Or standalone, e.g. on a test app built with `autoStart: false`:
 * app.middleware.add(csrfFormMiddleware({ headerName: 'x-csrf-token' }), { priority: 325 });
 * ```
 * @since 0.2.0
 */
export function csrfFormMiddleware(options: CsrfFormOptions = {}): MiddlewareFunction {
  // Resolved once at registration rather than per request (AI_GUIDELINES §14).
  const config = resolveCsrfConfig(options);
  let warned = false;

  return async (ctx: IRequestContext, next: NextFunction): Promise<void | HandlerResult> => {
    // Publish the field name BEFORE the short-circuits below (M95c §3.2):
    // `csrfTokenField` reads it to render the form, and the request that
    // renders the form is a GET — an ignored method. A write placed after the
    // `ignoreMethods` branch would never be visible to the one request that
    // needs it. The verifier below keeps reading its registration-time
    // resolution, so the hot path is unchanged.
    //
    // A FROZEN per-request object, never `config` itself: `config` is resolved
    // once at registration and shared by every request, so publishing it handed
    // the verifier's own configuration to any handler holding the context —
    // measured, one `…get(CSRF_CONFIG_STATE_KEY).ignoreMethods.add('POST')`
    // turned a 403 into a 200 for every later request in the process. Only
    // `fieldName` is published, which is all `csrfTokenField` reads and is a
    // string, so there is nothing left to mutate.
    const published: PublishedCsrfConfig = Object.freeze({ fieldName: config.fieldName });
    ctx.state.set(CSRF_CONFIG_STATE_KEY, published);
    // The token accessor for components that cannot import this package (the
    // Swagger UI token route). It hands out the token of a session this request
    // restored, and never starts a session.
    const access: ICsrfTokenAccess = Object.freeze({
      headerName: config.headerName,
      fieldName: config.fieldName,
      tokenForExistingSession: (): string | undefined =>
        getSession(ctx).isNew ? undefined : getCsrfToken(ctx),
    });
    ctx.state.set(CSRF_TOKEN_ACCESS_STATE_KEY, access);

    if (
      config.ignoreMethods.has(ctx.request.method.toUpperCase()) ||
      applyCsrfExemption(ctx, config, config.exclude)
    ) {
      await next();
      return;
    }

    try {
      await verifyWithConfig(ctx, config);
    } catch (error) {
      if (error instanceof CsrfTokenMismatchError) {
        const session = getSession(ctx);
        if (config.signInPage !== undefined && sessionEnded(session) && isBrowserForm(ctx)) {
          // An expired sign-in form and a browser that keeps no cookie look the
          // same, and the second reloads the form forever. Once, as anyone can send it.
          if (!warned && sessionNotRestored(session) && isSignInForm(ctx, config.signInPage)) {
            warned = true;
            warnAboutSignInForm(ctx);
          }
          ctx.response.redirect(config.signInPage, SEE_OTHER);
          return;
        }
        // The reason is deliberately not echoed to the client: it would tell an
        // attacker whether the session or the token was the problem.
        respondWithError(ctx, {
          status: FORBIDDEN,
          title: 'Forbidden',
          detail: 'CSRF token validation failed',
        });
        return;
      }
      throw error;
    }

    await next();
  };
}
