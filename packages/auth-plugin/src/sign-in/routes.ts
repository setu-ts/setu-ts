/**
 * The sign-in routes: login, callback, and logout (plan §3.4–§3.8). Internal:
 * registered by `AuthPlugin` when its `signIn` option is configured.
 *
 * Two routes per provider (`GET <basePath>/<name>/login`,
 * `GET <basePath>/<name>/callback`) and ONE logout for the whole plugin
 * (`POST <basePath>/logout`). Logout is `POST` so the session plugin's form CSRF
 * check applies when configured; the logout form in `docs/auth-sign-in.md` carries the
 * CSRF token field, because without it a composition with `csrf` configured
 * answers 403 on every logout.
 *
 * Failure handling is fixed by construction. Every refusal answers with one of a
 * small set of fixed strings — either a `401`/`403` body or a redirect carrying
 * one of the {@linkcode SignInErrorCode} values — and nothing a provider said
 * ever reaches a URL, a body, or a log line. A throwing seam is a refusal too:
 * no exception escapes these handlers, so a provider outage cannot become a 500
 * whose message quotes the provider.
 *
 * @module
 */

import type {
  AuthenticationEventReason,
  IPrincipal,
  SignInOutcome,
  IRequestContext,
  IRouterApi,
  IRuntimeServices,
  ISessionService,
  RouteDefinition,
} from '@setu-ts/common';
import { respondWithError } from '@setu-ts/common';
import type { IAuthHttp } from '../interfaces/index.ts';
import type { CompiledProvider, CompiledSignIn } from './config.ts';
import type { IssuerKeySet } from '../issuers/key-set-cache.ts';
import { JwtVerifier } from '../issuers/jwt-verifier.ts';
import { isAcceptableUrl, isAcceptableFetchUrl } from '../issuers/trusted-issuer.ts';
import { encodeBase64Url } from '../utils/base64url.ts';
import {
  ID_TOKEN_SESSION_KEY,
  RP_PROVIDER_SESSION_KEY,
  reportSignInEvent,
  tenantIdOf,
} from './auth-session-service.ts';
import type { IFederatedSignInOwner } from './auth-session-service.ts';
import { addPending, takePending } from './pending-state.ts';
import { createPkcePair } from './pkce.ts';
import { RETURN_TO_QUERY_PARAM, safeReturnTo } from './return-to.ts';
import { authorizationUrl, exchangeCode, fetchUserInfo } from './token-exchange.ts';
import { createStateChangeReporter } from '../issuers/failure-reporter.ts';
import type { StateChangeReporter } from '../issuers/failure-reporter.ts';
import { AuthCheckError, runAuthCheck } from '../utils/auth-check.ts';
import type { RunAuthCheck } from '../utils/auth-check.ts';
import { reportAuthFailure } from '../utils/failure-log.ts';
import { checkedPrincipal } from '../utils/principal.ts';

/** State and nonce entropy in bytes. */
const ENTROPY_BYTES = 32;

/** Wall-clock budget for one provider round trip (discovery, token, userinfo). */
export const PROVIDER_TIMEOUT_MS = 10_000;

export { RETURN_TO_QUERY_PARAM } from './return-to.ts';

/**
 * The fixed `?error=` codes a callback failure redirects with.
 *
 * These are the ONLY values that ever appear in a redirect, so an application can
 * branch on them and a provider's own wording never reaches a URL.
 */
export type SignInErrorCode =
  | 'provider-denied'
  | 'state-invalid'
  | 'exchange-failed'
  | 'profile-unavailable'
  | 'provider-unavailable';

/**
 * The fixed code of a sign-in that could not be decided: the provider did not
 * answer, or the application's `toPrincipal`, `sessionStamp` or `mfa.required` failed. A login route answers `503` with it.
 */
export const PROVIDER_UNAVAILABLE_DETAIL = 'provider-unavailable';

/** The fixed detail a callback answers with when `toPrincipal` refuses. */
export const PRINCIPAL_REFUSED_DETAIL = 'principal-refused';

/** Deps for {@linkcode registerSignInRoutes}. */
export interface SignInRouteDeps {
  /** Where the routes are registered. */
  readonly router: IRouterApi;
  /** The compiled `signIn` option. */
  readonly config: CompiledSignIn;
  /** Opens the session for a request; the session middleware must have run. */
  readonly sessionService: ISessionService;
  /** Records the signed-in principal. */
  readonly authSessionService: IFederatedSignInOwner;
  /** The outbound HTTP seam shared with the issuer key-set cache. */
  readonly http: IAuthHttp;
  /** Runtime services (entropy, clock, timers). */
  readonly runtime: IRuntimeServices;
  /** Key-set caches by provider name, for discovery-backed endpoints. */
  readonly keySets: ReadonlyMap<string, IssuerKeySet>;
  /** Best-effort debug reporting; a throwing implementation is ignored. */
  readonly debug?: (message: string) => void;
  /**
   * Best-effort warn reporting for a provider state change: the first failure
   * of a reason, or a change of reason, is written here. A throwing
   * implementation is ignored; omitted, the line is dropped.
   */
  readonly warn?: (message: string) => void;
  /** Runs each `toPrincipal`; the ambient timers bound it when omitted. */
  readonly check?: RunAuthCheck;
}

/** A provider's endpoints, from discovery (`oidc`) or configuration (`oauth2`). */
interface ResolvedEndpoints {
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly endSessionEndpoint: string | null;
  /** The provider promises an `iss` on every callback (RFC 9207 §3). */
  readonly namesItself: boolean;
}

/** The outcome of {@linkcode resolveEndpoints}: endpoints, or a fixed reason code. */
type EndpointResolution =
  | { readonly ok: true; readonly endpoints: ResolvedEndpoints }
  | { readonly ok: false; readonly reason: string };

/**
 * Runs `body` with a signal that aborts after `timeoutMs`, mapping any throw —
 * the abort included — to `null`.
 *
 * The timer comes from `runtime` rather than `AbortSignal.timeout`, matching the
 * rest of the plugin, so a test's fake clock controls it and the handle is one the
 * runtime can clear. A throwing seam must not escape as a 500: `null` means
 * "the provider did not answer", and the caller turns that into a fixed refusal.
 */
export async function attempt<T>(
  runtime: IRuntimeServices,
  timeoutMs: number,
  body: (signal: AbortSignal) => Promise<T>,
): Promise<T | null> {
  const controller = new AbortController();
  // Raced rather than trusted: an injected seam that ignores the signal would
  // otherwise hold the request, and the application's shutdown drain, open.
  const expired = Promise.withResolvers<null>();
  const timer = runtime.setTimeout(() => {
    controller.abort();
    expired.resolve(null);
  }, timeoutMs);
  try {
    return await Promise.race([body(controller.signal), expired.promise]);
  } catch {
    return null;
  } finally {
    runtime.clearTimeout(timer);
  }
}

/**
 * Resolves a provider's endpoints.
 *
 * For `oidc` they come from the SAME cached, issuer-checked discovery document
 * that supplies `jwks_uri`, so the authorization redirect and the verification
 * cannot be pointed at different servers by one spoofed document. Answers a
 * fixed reason code when the document cannot be read or lacks the endpoint the
 * caller needs: `'key-set-missing'`, the key set's last discovery failure (or
 * `'discovery-stale'`), or `'discovery-endpoint-invalid'`. Reasons never carry
 * response data or issuer values.
 */
async function resolveEndpoints(
  provider: CompiledProvider,
  keySets: ReadonlyMap<string, IssuerKeySet>,
): Promise<EndpointResolution> {
  if (provider.kind === 'oauth2') {
    // compileSignIn has already refused a missing or non-https endpoint.
    return {
      ok: true,
      endpoints: {
        authorizationEndpoint: provider.authorizationEndpoint ?? '',
        tokenEndpoint: provider.tokenEndpoint ?? '',
        endSessionEndpoint: null,
        namesItself: false,
      },
    };
  }
  const keySet = keySets.get(provider.name);
  const issuer = provider.compiledIssuer;
  if (keySet === undefined || issuer === undefined) {
    return { ok: false, reason: 'key-set-missing' };
  }
  const document = await keySet.discovery();
  if (document === null) {
    return { ok: false, reason: keySet.lastDiscoveryFailure() ?? 'discovery-stale' };
  }
  const authorizationEndpoint = document.authorization_endpoint;
  const tokenEndpoint = document.token_endpoint;
  // The same https-or-loopback rule `jwks_uri` gets: an `http` token endpoint
  // would receive the client secret in cleartext, and an authorization endpoint
  // becomes a `Location` header the user's browser follows.
  if (!isBrowserEndpoint(authorizationEndpoint) || !isFetchEndpoint(tokenEndpoint)) {
    return { ok: false, reason: 'discovery-endpoint-invalid' };
  }
  const endSession = document.end_session_endpoint;
  return {
    ok: true,
    endpoints: {
      authorizationEndpoint,
      tokenEndpoint,
      endSessionEndpoint: isBrowserEndpoint(endSession) ? endSession : null,
      namesItself: document.authorization_response_iss_parameter_supported === true,
    },
  };
}

/** A discovery-supplied endpoint: a string that is https, or http on loopback. */
function isFetchEndpoint(value: unknown): value is string {
  return typeof value === 'string' && isAcceptableFetchUrl(value);
}

/** A browser endpoint may use a localhost subdomain. */
function isBrowserEndpoint(value: unknown): value is string {
  return typeof value === 'string' && isAcceptableUrl(value);
}

/** The operator line for a provider whose endpoints could not be resolved. */
function providerUnavailableMessage(provider: CompiledProvider, reason: string): string {
  return `auth-plugin: signIn['${provider.name}'] provider unavailable (${reason})`;
}

/**
 * Answers a callback failure: a redirect with a fixed code when the provider
 * configured `failureRedirect`, otherwise a `401` with the code as its detail
 * (`503` for `provider-unavailable`, which says nothing about the caller),
 * written through the error responder so it honours the application's
 * configured error format.
 *
 * The caller must return the result, which is why this returns rather than throws
 * — a thrown refusal would reach the kernel's error handler on top of a response
 * that has already been written.
 */
function fail(
  provider: CompiledProvider,
  ctx: IRequestContext,
  code: SignInErrorCode,
): FlowOutcome {
  const target = provider.failureRedirect;
  if (target === undefined) {
    // Fixed detail, never a provider message: an unauthorized caller learns only
    // which check failed, in one fixed word.
    respondWithError(
      ctx,
      code === PROVIDER_UNAVAILABLE_DETAIL
        ? { status: 503, title: 'Service Unavailable', detail: code }
        : { status: 401, title: 'Unauthorized', detail: code },
    );
    return null;
  }
  // The code is one of a few literals, so nothing here can be influenced by the
  // caller or by the provider.
  const separator = target.includes('?') ? '&' : '?';
  return `${target}${separator}error=${code}`;
}

/**
 * Reports one failed OAuth 2.0 / OpenID Connect sign-in attempt:
 * the fixed code and, when the request resolved one, the tenant. Never the
 * provider's own wording, the submitted `state` or `code`, or anything the
 * caller supplied — the event carries `method`, `reason`, and server-side
 * knowledge only.
 */
function reportFailure(
  deps: SignInRouteDeps,
  ctx: IRequestContext,
  reason: AuthenticationEventReason,
): void {
  reportSignInEvent(deps.authSessionService, {
    type: 'sign-in-failed',
    method: 'oauth',
    reason,
    ...tenantIdOf(ctx),
  });
}

/**
 * Answers a callback failure AND reports it: the refusal is written
 * first, so the response is decided before any listener runs and a listener
 * can never change it.
 */
function failWithEvent(
  provider: CompiledProvider,
  ctx: IRequestContext,
  code: SignInErrorCode,
  deps: SignInRouteDeps,
): FlowOutcome {
  const outcome = fail(provider, ctx, code);
  reportFailure(deps, ctx, code);
  return outcome;
}

/**
 * What a sign-in flow resolves to: the URL to redirect to, or `null` when it has
 * already written a refusal through the error responder.
 */
type FlowOutcome = string | null;

/** Where a flow hands its redirect target to the route's terminal handler. */
export const REDIRECT_STATE_KEY = 'auth-plugin:sign-in-redirect';

/**
 * Wraps a sign-in flow as a route.
 *
 * The flow runs as route middleware and the terminal redirect is the handler.
 * The split exists because a refusal is written through `respondWithError` —
 * so it honours the application's configured error format (M70f) — and that
 * seam writes the response without producing the `HandlerResult` a route
 * handler must return. A middleware may short-circuit without one; a refusal
 * therefore never calls `next()`, and the handler runs only for a redirect.
 */
function flowRoute(flow: (ctx: IRequestContext) => Promise<FlowOutcome>): RouteDefinition {
  return {
    middleware: [
      async (ctx, next) => {
        const target = await flow(ctx);
        if (target === null) {
          return;
        }
        ctx.state.set(REDIRECT_STATE_KEY, target);
        await next();
      },
    ],
    handler: (ctx) => ctx.response.redirect(String(ctx.state.get(REDIRECT_STATE_KEY)), 302),
    // Browser redirects and a form post carrying a session cookie, not API
    // operations: none of these routes is listed in the OpenAPI document.
    schema: { excludeFromDocument: true },
  };
}

/** Answers `403` for an identity the application's `toPrincipal` refused. */
function refusePrincipal(ctx: IRequestContext): void {
  respondWithError(ctx, { status: 403, title: 'Forbidden', detail: PRINCIPAL_REFUSED_DETAIL });
}

/**
 * Registers one provider's login route: mint `state`, a PKCE pair, and (for
 * `oidc`) a `nonce`, store them in the session, and redirect to the provider.
 */
function registerLogin(
  router: IRouterApi,
  provider: CompiledProvider,
  deps: SignInRouteDeps,
  reporter: StateChangeReporter,
): void {
  router.get(
    provider.loginPath,
    flowRoute(async (ctx): Promise<FlowOutcome> => {
      const resolved = await resolveEndpoints(provider, deps.keySets);
      if (!resolved.ok) {
        // Refused rather than redirecting to a half-known authorization URL: the
        // alternative is sending a user's browser to an endpoint we never read.
        // `503`, not `401`: nothing is wrong with the caller — the provider's
        // discovery document could not be read.
        reporter.failed(
          provider.name,
          resolved.reason,
          providerUnavailableMessage(provider, resolved.reason),
        );
        respondWithError(ctx, {
          status: 503,
          title: 'Service Unavailable',
          detail: PROVIDER_UNAVAILABLE_DETAIL,
        });
        return null;
      }
      reporter.recovered(provider.name);
      const endpoints = resolved.endpoints;

      const session = deps.sessionService.from(ctx);
      const state = encodeBase64Url(deps.runtime.randomBytes(ENTROPY_BYTES));
      const pkce = await createPkcePair(deps.runtime);
      const nonce =
        provider.kind === 'oidc'
          ? encodeBase64Url(deps.runtime.randomBytes(ENTROPY_BYTES))
          : undefined;
      // `returnTo` is read HERE and stored in the entry; the callback never trusts a
      // value that arrived on its own URL, which is where an attacker could put one.
      const returnTo = safeReturnTo(ctx.query[RETURN_TO_QUERY_PARAM]);
      addPending(session, {
        state,
        provider: provider.name,
        verifier: pkce.verifier,
        ...(nonce === undefined ? {} : { nonce }),
        returnTo,
        createdAt: deps.runtime.now(),
      });

      return authorizationUrl({
        authorizationEndpoint: endpoints.authorizationEndpoint,
        clientId: provider.clientId,
        scopes: provider.scopes,
        redirectUri: provider.redirectUri,
        state,
        ...(nonce === undefined ? {} : { nonce }),
        challenge: pkce.challenge,
      });
    }),
  );
}

/**
 * Verifies an `oidc` ID token and returns its claims, `null` when it is refused,
 * or `'no-key-set'` when the provider's keys could not be read.
 *
 * The verifier is the one M100b uses for bearer access tokens from the same
 * provider, so an ID token cannot be checked to a weaker standard than an access
 * token from that provider. On top of it: the `nonce` must match the attempt, and
 * when `aud` carries several values the authorized party (`azp`) must name this
 * client — otherwise a token minted for a different client of the same issuer
 * would be accepted.
 */
async function verifyIdToken(
  provider: CompiledProvider,
  idToken: string,
  expectedNonce: string | undefined,
  deps: SignInRouteDeps,
): Promise<Readonly<Record<string, unknown>> | 'no-key-set' | null> {
  const keySet = deps.keySets.get(provider.name);
  const issuer = provider.compiledIssuer;
  if (keySet === undefined || issuer === undefined) {
    return null;
  }
  const verifier = new JwtVerifier({
    keySet,
    runtime: deps.runtime,
    algorithms: issuer.algorithms,
    // The audience IS the client id: compileSignIn put it there deliberately, so
    // an ID token minted for another client fails here rather than at the app.
    audience: issuer.audiences,
    clockToleranceSec: issuer.clockToleranceSec,
  });
  const outcome = await verifier.verify(idToken);
  if (outcome.ok === false) {
    deps.debug?.(`auth-plugin: signIn['${provider.name}'] id_token refused (${outcome.reason})`);
    return outcome.reason === 'no-key-set' ? outcome.reason : null;
  }
  const claims = outcome.claims;
  // OIDC Core §3.1.3.7 step 2. The shared verifier leaves `iss` to its caller
  // (M100b binds it by the issuer lookup), so the ID-token path checks it here.
  if (claims.iss !== provider.issuer) {
    deps.debug?.(`auth-plugin: signIn['${provider.name}'] id_token iss mismatch`);
    return null;
  }
  if (expectedNonce === undefined || claims.nonce !== expectedNonce) {
    // Without a matching nonce this may be an ID token replayed from another
    // login attempt by the same provider.
    deps.debug?.(`auth-plugin: signIn['${provider.name}'] id_token nonce mismatch`);
    return null;
  }
  const aud = claims.aud;
  if (Array.isArray(aud) && aud.length > 1 && claims.azp !== provider.clientId) {
    deps.debug?.(`auth-plugin: signIn['${provider.name}'] id_token azp mismatch`);
    return null;
  }
  // OIDC Core §2: `sub` is the user's identity, so a mapper must never see a token without one.
  if (typeof claims.sub !== 'string' || claims.sub === '') {
    deps.debug?.(`auth-plugin: signIn['${provider.name}'] id_token has no sub`);
    return null;
  }
  return claims;
}

/**
 * The two errors a provider reports through the browser instead of a `500` or
 * `503`, which a redirect cannot carry (RFC 6749 §4.1.2.1). Neither is a refusal.
 */
const PROVIDER_OUTAGE_ERRORS: ReadonlySet<string> = new Set([
  'server_error',
  'temporarily_unavailable',
]);

/**
 * Registers one provider's callback route.
 *
 * The order is fixed: `state` → issuer → provider-reported error → code →
 * endpoints → token exchange → ID-token or userinfo verification → `toPrincipal`
 * → `signIn` → `onTokens` → redirect. The pending entry is consumed BEFORE the
 * exchange, so a replayed callback finds nothing.
 */
function registerCallback(
  router: IRouterApi,
  provider: CompiledProvider,
  deps: SignInRouteDeps,
  reporter: StateChangeReporter,
): void {
  // Apart from the login route's key: a login that can read the provider's
  // document says nothing about a token endpoint that is down.
  const reportKey = `${provider.name} callback`;
  // The browser carries this one, so it neither hides nor ends what the server saw.
  const redirectKey = `${provider.name} redirect`;
  const unavailable = (ctx: IRequestContext, reason: string): FlowOutcome => {
    reporter.failed(reportKey, reason, providerUnavailableMessage(provider, reason));
    return failWithEvent(provider, ctx, PROVIDER_UNAVAILABLE_DETAIL, deps);
  };
  router.get(
    provider.callbackPath,
    flowRoute(async (ctx): Promise<FlowOutcome> => {
      const session = deps.sessionService.from(ctx);
      const taken = takePending(
        session,
        ctx.query.state ?? null,
        provider.name,
        deps.runtime.now(),
      );
      if (taken.ok === false) {
        // `unknown-state`, `wrong-provider`, and `expired` all mean the same thing
        // to the caller: this callback does not belong to an attempt this server
        // started. All three are reported as `state-invalid`.
        deps.debug?.(`auth-plugin: signIn['${provider.name}'] callback refused (state-invalid)`);
        return failWithEvent(provider, ctx, 'state-invalid', deps);
      }
      const entry = taken.entry;
      // RFC 9207: a provider that names itself in `iss` must name the issuer this
      // attempt was started against. The pending entry already binds the provider
      // by NAME; this binds it by the provider's own assertion, which is what
      // defeats a mix-up between two providers sharing a redirect. Checked after
      // the entry is consumed, so a mix-up attempt cannot be retried.
      const reportedIssuer = ctx.query.iss;
      if (
        reportedIssuer !== undefined &&
        provider.issuer !== undefined &&
        reportedIssuer !== provider.issuer
      ) {
        deps.debug?.(`auth-plugin: signIn['${provider.name}'] callback refused (iss mismatch)`);
        return failWithEvent(provider, ctx, 'state-invalid', deps);
      }
      // A provider that promises to name itself and did not is refused for the
      // same reason. Endpoints that could not be read are reported further down.
      const resolved = await resolveEndpoints(provider, deps.keySets);
      if (reportedIssuer === undefined && resolved.ok && resolved.endpoints.namesItself) {
        deps.debug?.(`auth-plugin: signIn['${provider.name}'] callback refused (iss missing)`);
        return failWithEvent(provider, ctx, 'state-invalid', deps);
      }
      // The provider's own failure: the user denied, or the request was rejected.
      // Read after `state`, so nobody else can report one for this login.
      // `error_description` is read by nobody.
      if (typeof ctx.query.error === 'string') {
        if (PROVIDER_OUTAGE_ERRORS.has(ctx.query.error)) {
          // One reason for both codes: the caller must not choose when a line is a new one.
          reporter.failed(
            redirectKey,
            'reported-by-redirect',
            providerUnavailableMessage(provider, ctx.query.error),
          );
          return failWithEvent(provider, ctx, PROVIDER_UNAVAILABLE_DETAIL, deps);
        }
        return failWithEvent(provider, ctx, 'provider-denied', deps);
      }
      const code = ctx.query.code;
      if (typeof code !== 'string' || code.length === 0) {
        return failWithEvent(provider, ctx, 'exchange-failed', deps);
      }
      if (!resolved.ok) {
        return unavailable(ctx, resolved.reason);
      }
      const endpoints = resolved.endpoints;

      const exchanged = await attempt(deps.runtime, PROVIDER_TIMEOUT_MS, (signal) =>
        exchangeCode(deps.http, {
          tokenEndpoint: endpoints.tokenEndpoint,
          clientId: provider.clientId,
          ...(provider.clientSecret === undefined ? {} : { clientSecret: provider.clientSecret }),
          auth: provider.tokenEndpointAuth,
          code,
          verifier: entry.verifier,
          redirectUri: provider.redirectUri,
          signal,
        }),
      );
      if (exchanged === null || (!exchanged.ok && exchanged.reason === 'provider-unavailable')) {
        return unavailable(ctx, 'token-endpoint');
      }
      if (!exchanged.ok) {
        return failWithEvent(provider, ctx, 'exchange-failed', deps);
      }
      const tokens = exchanged.tokens;

      let claims: Readonly<Record<string, unknown>>;
      if (provider.kind === 'oidc') {
        const idToken = tokens.idToken;
        if (typeof idToken !== 'string') {
          // An oidc provider that returns no ID token gave us no verifiable
          // assertion of who the user is, so there is nothing to map.
          return failWithEvent(provider, ctx, 'exchange-failed', deps);
        }
        const verified = await verifyIdToken(provider, idToken, entry.nonce, deps);
        if (verified === 'no-key-set') {
          return unavailable(ctx, verified);
        }
        if (verified === null) {
          return failWithEvent(provider, ctx, 'exchange-failed', deps);
        }
        claims = verified;
      } else {
        const profile = await attempt(deps.runtime, PROVIDER_TIMEOUT_MS, (signal) =>
          fetchUserInfo(deps.http, {
            userinfoEndpoint: provider.userinfoEndpoint ?? '',
            accessToken: tokens.accessToken,
            signal,
          }),
        );
        if (profile === null || (!profile.ok && profile.reason === 'provider-unavailable')) {
          return unavailable(ctx, 'userinfo-endpoint');
        }
        if (!profile.ok) {
          return failWithEvent(provider, ctx, 'profile-unavailable', deps);
        }
        claims = profile.claims;
      }
      reporter.recovered(reportKey);
      reporter.recovered(redirectKey);

      // A callback of the application that failed has decided nothing: a mapper
      // refuses with `null`.
      const undecided = (error: unknown): FlowOutcome => {
        // An unusable user is the application's mistake, thrown as such.
        if (!(error instanceof AuthCheckError)) throw error;
        // Its class only: the text may quote claims.
        reportAuthFailure(ctx.services, error.source, error.cause);
        return failWithEvent(provider, ctx, PROVIDER_UNAVAILABLE_DETAIL, deps);
      };
      const source = `signIn['${provider.name}'].toPrincipal`;
      let principal: IPrincipal | null;
      try {
        principal = await (deps.check ?? runAuthCheck)(source, async () =>
          checkedPrincipal(await provider.toPrincipal(claims), source),
        );
      } catch (error) {
        return undecided(error);
      }
      if (principal === null) {
        // The application refused this identity (a deactivated account, say): 403,
        // not a redirect, because nothing about the attempt was malformed.
        refusePrincipal(ctx);
        reportFailure(deps, ctx, 'principal-refused');
        return null;
      }

      // Awaited: an unawaited rejection would leave the user looking at a
      // redirected page where no identity was recorded.
      let outcome: SignInOutcome;
      try {
        outcome = await deps.authSessionService.signIn(ctx, principal, {
          methods: ['fed'],
          eventMethod: 'oauth',
        });
      } catch (error) {
        return undecided(error);
      }
      // The completed federated sign-in is reported HERE, not by
      // `signIn`: the record's `'fed'` method cannot say which federation
      // carried it, and this route is the only place that knows. A sign-in
      // held back for a second factor is not a completion and reports nothing.
      if (outcome.status === 'signed-in') {
        reportSignInEvent(deps.authSessionService, {
          type: 'signed-in',
          method: 'oauth',
          userId: principal.id,
          ...tenantIdOf(ctx),
        });
      }
      // The ID token is stored only when RP-initiated logout opted in: a provider ID
      // token routinely runs to kilobytes, and past the session cookie's 4096-byte
      // budget the session plugin throws at commit — which would break the SIGN-IN,
      // not the logout that wanted the token.
      // Written AFTER signIn, which clears both keys: this sign-in owns them —
      // including when it is held pending a second factor, since the promotion
      // that completes it keeps them.
      if (provider.rpInitiatedLogout !== undefined) {
        session.set(RP_PROVIDER_SESSION_KEY, provider.name);
        if (provider.rpInitiatedLogout.idTokenHint && typeof tokens.idToken === 'string') {
          session.set(ID_TOKEN_SESSION_KEY, tokens.idToken);
        }
      }
      if (provider.onTokens !== undefined) {
        try {
          await provider.onTokens(tokens);
        } catch {
          // The provider has authenticated the user. Dropping the tokens is better
          // than failing a completed login because an application callback threw.
          deps.debug?.(`auth-plugin: signIn['${provider.name}'] onTokens threw`);
        }
      }
      // A sign-in held back for a second factor is not signed in, so sending the
      // browser to `returnTo` would land it on a page that answers anonymous with
      // no hint of why. The configured code form is where it goes instead.
      if (outcome.status === 'second-factor-required') {
        return deps.config.mfa?.challengePath ?? entry.returnTo;
      }
      return entry.returnTo;
    }),
  );
}

/**
 * Registers the single logout route.
 *
 * Reads the stored ID token BEFORE destroying the session, because on the store
 * strategy `signOut` deletes the entry the session id points at, and the hint has
 * to be in hand before that happens.
 */
function registerLogout(
  router: IRouterApi,
  deps: SignInRouteDeps,
  reporter: StateChangeReporter,
): void {
  router.post(
    deps.config.logoutPath,
    flowRoute(async (ctx): Promise<FlowOutcome> => {
      const provider = deps.config.rpLogoutProvider;
      const session = deps.sessionService.from(ctx);
      // Only a session that actually signed in through the RP-logout provider is
      // sent there: a password user, a user of another provider, or an anonymous
      // POST ends the local session only.
      const wantsRpLogout =
        provider !== null &&
        provider.rpInitiatedLogout !== undefined &&
        session.get<string>(RP_PROVIDER_SESSION_KEY) === provider.name;
      const idTokenHint = wantsRpLogout ? session.get<string>(ID_TOKEN_SESSION_KEY) : undefined;

      // Local session first: whatever the provider does afterwards, this application
      // must stop asserting the identity.
      deps.authSessionService.signOut(ctx);

      if (!wantsRpLogout || provider === null) {
        return '/';
      }
      const resolved = await resolveEndpoints(provider, deps.keySets);
      if (!resolved.ok) {
        reporter.failed(
          provider.name,
          resolved.reason,
          providerUnavailableMessage(provider, resolved.reason),
        );
      } else {
        reporter.recovered(provider.name);
      }
      const endSession = resolved.ok ? resolved.endpoints.endSessionEndpoint : undefined;
      if (endSession === null || endSession === undefined) {
        // Discovery does not advertise an end-session endpoint, so there is no
        // provider session to end; the local sign-out is the whole answer.
        deps.debug?.(
          `auth-plugin: signIn['${provider.name}'] has no end_session_endpoint; local logout only`,
        );
        return '/';
      }
      const params = new URLSearchParams({
        client_id: provider.clientId,
        post_logout_redirect_uri: provider.rpInitiatedLogout.postLogoutRedirectUri,
      });
      // OpenID Connect RP-Initiated Logout 1.0 §2 accepts a request without
      // `id_token_hint`; it is sent only when the application opted in and one is
      // actually stored.
      if (provider.rpInitiatedLogout.idTokenHint === true && typeof idTokenHint === 'string') {
        params.set('id_token_hint', idTokenHint);
      }
      const separator = endSession.includes('?') ? '&' : '?';
      return `${endSession}${separator}${params.toString()}`;
    }),
  );
}

/**
 * Registers every sign-in route for the compiled configuration.
 *
 * @param deps - The router, compiled configuration, and the services the routes need
 */
export function registerSignInRoutes(deps: SignInRouteDeps): void {
  // One reporter for the whole plugin: the login route and the logout path
  // surface the same provider outage, and the key is the provider name.
  const reporter = createStateChangeReporter({
    warn: (message) => deps.warn?.(message),
    debug: (message) => deps.debug?.(message),
  });
  for (const provider of deps.config.providers) {
    registerLogin(deps.router, provider, deps, reporter);
    registerCallback(deps.router, provider, deps, reporter);
  }
  registerLogout(deps.router, deps, reporter);
}
