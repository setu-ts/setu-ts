/**
 * The SAML service-provider routes: login, assertion consumer service, and
 * metadata (M100f plan §3.3–§3.6). Internal: registered by `AuthPlugin` when a
 * `saml` sign-in provider is configured.
 *
 * Three routes per provider: `GET <basePath>/<name>/login` issues an
 * AuthnRequest over the HTTP-Redirect binding, `POST <basePath>/<name>/acs`
 * consumes the IdP's response over HTTP-POST, and
 * `GET <basePath>/<name>/metadata` publishes the SP descriptor.
 *
 * Signature, audience, time window and `InResponseTo` are checked by
 * node-saml. Three checks node-saml 5.1.0 does NOT make on an authentication
 * response are made here, by reading the verified assertion: its `Issuer`
 * must equal the configured IdP entity id (the library's `idpIssuer` is read
 * only for logout messages), one bearer `SubjectConfirmation` must meet every
 * condition of the sign-in profile (see `isOurConfirmation`), and the assertion
 * `ID` is claimed once in the store, so a captured response cannot be posted
 * twice. Weak algorithms are refused before the library runs (`response-text.ts`).
 * The pending request is bound to the browser that started the login through
 * a `__Host-` cookie, and the ACS reads `provider`, `returnTo` and `binding`
 * only from the record IT consumed.
 *
 * Failures answer with a fixed `401` detail or a fixed `?error=` redirect; the
 * library's own message is reported at `debug` and never returned.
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
} from '@setu-ts/common';
import { parseFormBody, respondWithError } from '@setu-ts/common';
import type { SamlProfile } from '../interfaces/index.ts';
import type { SamlPendingRequest } from '../stores/saml-request-store.ts';
import { encodeBase64Url } from '../utils/base64url.ts';
import { reportSignInEvent, tenantIdOf } from '../sign-in/auth-session-service.ts';
import type { IFederatedSignInOwner } from '../sign-in/auth-session-service.ts';
import {
  PRINCIPAL_REFUSED_DETAIL,
  PROVIDER_UNAVAILABLE_DETAIL,
  REDIRECT_STATE_KEY,
  RETURN_TO_QUERY_PARAM,
} from '../sign-in/routes.ts';
import { safeReturnTo } from '../sign-in/return-to.ts';
import type { CompiledSamlProvider } from './config.ts';
import { AuthCheckError, runAuthCheck } from '../utils/auth-check.ts';
import type { RunAuthCheck } from '../utils/auth-check.ts';
import { reportAuthFailure } from '../utils/failure-log.ts';
import { checkedPrincipal } from '../utils/principal.ts';
import type {
  SamlCacheProvider,
  SamlConstructor,
  SamlInstance,
  SamlLibraryProfile,
} from './engine.ts';
import { checkedResponseText } from './response-text.ts';
import { buildLibraryConfig, SAML_CLOCK_SKEW_MS, SAML_PENDING_TTL_MS } from './engine.ts';
import {
  bindingMatches,
  clearBindingCookie,
  readBindingCookie,
  setBindingCookie,
} from './binding-cookie.ts';

/** Binding-cookie entropy in bytes. */
const BINDING_BYTES = 32;

/** The SAML metadata media type (SAML 2.0 Metadata §4.1.1). */
export const SAML_METADATA_CONTENT_TYPE = 'application/samlmetadata+xml';

/**
 * The fixed `?error=` codes (or `401` details) an ACS failure answers with.
 *
 * - `assertion-invalid` — the response did not verify: signature, issuer,
 *   audience, recipient, time window, an encrypted or unsigned assertion, or a
 *   replayed assertion id.
 * - `state-invalid` — the response does not belong to a login this browser
 *   started: no pending request, another provider's request, or a missing or
 *   mismatched binding cookie.
 * - `provider-unavailable`: the login could not be decided, because the store or
 *   the application's `toPrincipal`, `sessionStamp` or `mfa.required` failed. It answers `503`, not `401`.
 */
export type SamlErrorCode = 'assertion-invalid' | 'state-invalid' | 'provider-unavailable';

/** A provider with its loaded library constructor. */
export interface LoadedSamlProvider {
  readonly provider: CompiledSamlProvider;
  readonly SAML: SamlConstructor;
}

/** Deps for {@linkcode registerSamlRoutes}. */
export interface SamlRouteDeps {
  readonly router: IRouterApi;
  readonly providers: readonly LoadedSamlProvider[];
  readonly authSessionService: IFederatedSignInOwner;
  readonly runtime: IRuntimeServices;
  /** Where a sign-in held for a second factor goes; else its `returnTo`. */
  readonly challengePath?: string;
  /** Best-effort debug reporting. */
  readonly debug?: (message: string) => void;
  /** Runs each `toPrincipal`; the ambient timers bound it when omitted. */
  readonly check?: RunAuthCheck;
}

/** A flow's result: the redirect target, or `null` when a refusal was written. */
type FlowOutcome = string | null;

/** A route whose flow runs as middleware and whose terminal handler redirects. */
function flowRoute(flow: (ctx: IRequestContext) => Promise<FlowOutcome>) {
  return {
    middleware: [
      async (ctx: IRequestContext, next: () => Promise<void>) => {
        const target = await flow(ctx);
        if (target === null) {
          return;
        }
        ctx.state.set(REDIRECT_STATE_KEY, target);
        await next();
      },
    ],
    handler: (ctx: IRequestContext) =>
      ctx.response.redirect(String(ctx.state.get(REDIRECT_STATE_KEY)), 302),
    // A browser redirect and the identity provider's form post, not API
    // operations: neither is listed in the OpenAPI document.
    schema: { excludeFromDocument: true },
  };
}

/** Answers an ACS failure: a fixed redirect, or a `401` or `503` with the code as detail. */
function fail(
  provider: CompiledSamlProvider,
  ctx: IRequestContext,
  code: SamlErrorCode,
): FlowOutcome {
  const target = provider.failureRedirect;
  if (target === undefined) {
    respondWithError(
      ctx,
      code === PROVIDER_UNAVAILABLE_DETAIL
        ? { status: 503, title: 'Service Unavailable', detail: code }
        : { status: 401, title: 'Unauthorized', detail: code },
    );
    return null;
  }
  const separator = target.includes('?') ? '&' : '?';
  return `${target}${separator}error=${code}`;
}

/**
 * Reports one refused SAML sign-in attempt: the fixed code and,
 * when the request resolved one, the tenant. Never the library's own message
 * and never the submitted assertion — the event carries `method`, `reason`,
 * and server-side knowledge only.
 */
function reportFailure(
  deps: SamlRouteDeps,
  ctx: IRequestContext,
  reason: AuthenticationEventReason,
): void {
  reportSignInEvent(deps.authSessionService, {
    type: 'sign-in-failed',
    method: 'saml',
    reason,
    ...tenantIdOf(ctx),
  });
}

/**
 * Answers an ACS failure AND reports it: the refusal is written
 * first, so the response is decided before any listener runs and a listener
 * can never change it.
 */
function failWithEvent(
  provider: CompiledSamlProvider,
  ctx: IRequestContext,
  code: SamlErrorCode,
  deps: SamlRouteDeps,
): FlowOutcome {
  const outcome = fail(provider, ctx, code);
  reportFailure(deps, ctx, code);
  return outcome;
}

/** Reads a value only if it is a non-empty string. */
function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Reads `node.$[name]` from an xml2js node. */
function attributeOf(node: unknown, name: string): unknown {
  if (typeof node !== 'object' || node === null) {
    return undefined;
  }
  const attrs = (node as Record<string, unknown>).$;
  return typeof attrs === 'object' && attrs !== null
    ? (attrs as Record<string, unknown>)[name]
    : undefined;
}

/** Reads `node[name]` as an array of child nodes. */
function childrenOf(node: unknown, name: string): readonly unknown[] {
  if (typeof node !== 'object' || node === null) {
    return [];
  }
  const value = (node as Record<string, unknown>)[name];
  return Array.isArray(value) ? value : [];
}

/** Reads an xml2js element's text: a bare string, or its `_` character key. */
function textOf(node: unknown): string | undefined {
  if (typeof node === 'string') {
    return stringOf(node);
  }
  return typeof node === 'object' && node !== null
    ? stringOf((node as Record<string, unknown>)._)
    : undefined;
}

/** Whether an xml2js element has child elements; `_` is its text and `$` its attributes. */
function hasChildElements(node: unknown): boolean {
  return (
    typeof node === 'object' &&
    node !== null &&
    Object.keys(node).some((key) => key !== '_' && key !== '$')
  );
}

/** The only confirmation method the browser sign-in profile accepts (SAML Profiles §4.1.4.2). */
const BEARER = 'urn:oasis:names:tc:SAML:2.0:cm:bearer';

/** One `SubjectConfirmation`, as the verified assertion states it. */
interface Confirmation {
  readonly method: unknown;
  /** The `SubjectConfirmationData` elements; exactly one is expected. */
  readonly data: readonly {
    readonly recipient: unknown;
    readonly inResponseTo: unknown;
    readonly notBefore: unknown;
    readonly notOnOrAfter: unknown;
  }[];
}

/**
 * Whether one confirmation meets every condition of SAML Profiles §4.1.4.2:
 * bearer, for this endpoint, answering this login, still valid, and without a
 * `NotBefore`. The conditions are checked on ONE confirmation together, so a
 * valid part of one cannot stand in for a bad part of another.
 */
function isOurConfirmation(
  confirmation: Confirmation,
  acsUrl: string,
  requestId: string,
  now: number,
): boolean {
  const [data, ...others] = confirmation.data;
  if (confirmation.method !== BEARER || data === undefined || others.length > 0) return false;
  return (
    data.recipient === acsUrl &&
    data.inResponseTo === requestId &&
    data.notBefore === undefined &&
    now < timeOf(data.notOnOrAfter) + SAML_CLOCK_SKEW_MS
  );
}

/** Reads a SAML time as milliseconds, `NaN` when it is not one. */
function timeOf(value: unknown): number {
  return typeof value === 'string' ? Date.parse(value) : Number.NaN;
}

/** What the plugin reads from the verified assertion itself. */
interface AssertionFacts {
  readonly id: string;
  /** Every `SubjectConfirmation` of the subject. */
  readonly confirmations: readonly Confirmation[];
  /** The assertion's `Issuer` element text, or `undefined` when absent. */
  readonly issuer: string | undefined;
  /** The `Subject`'s `NameID` element text, or `undefined` when absent. */
  readonly nameID: string | undefined;
  /** The `NameID` `Format`, when present. */
  readonly nameIDFormat: string | undefined;
  /** The first `AuthnStatement` `SessionIndex`, when present. */
  readonly sessionIndex: string | undefined;
  /** The latest `NotOnOrAfter` found, in ms; `0` when none could be read. */
  readonly expiresAt: number;
  /** Every attribute's text values, by attribute `Name`. */
  readonly attributes: Readonly<Record<string, readonly string[]>>;
}

/**
 * The `AttributeStatement` values by `Name`, always as lists. Two attributes
 * with one name add up. A value that is not text alone (nested elements, also
 * beside text, or an empty element) is left out, so an attribute without text is an empty list.
 */
function attributesOf(assertion: unknown): Readonly<Record<string, readonly string[]>> {
  const values = new Map<string, string[]>();
  for (const statement of childrenOf(assertion, 'AttributeStatement')) {
    for (const attribute of childrenOf(statement, 'Attribute')) {
      const name = stringOf(attributeOf(attribute, 'Name'));
      if (name === undefined) continue;
      const list = values.get(name) ?? [];
      for (const value of childrenOf(attribute, 'AttributeValue')) {
        const text = hasChildElements(value) ? undefined : textOf(value);
        if (text !== undefined) list.push(text);
      }
      values.set(name, list);
    }
  }
  return Object.freeze(
    Object.fromEntries([...values].map(([name, list]) => [name, Object.freeze(list)] as const)),
  );
}

/**
 * Extracts the assertion `ID`, its confirmations and the latest `NotOnOrAfter`,
 * from the VERIFIED assertion the library returned
 * (`getAssertion()` parses the signed XML, not the unsigned envelope).
 */
function assertionFacts(profile: SamlLibraryProfile): AssertionFacts | null {
  const parsed = typeof profile.getAssertion === 'function' ? profile.getAssertion() : undefined;
  const assertion =
    typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>).Assertion
      : undefined;
  const id = stringOf(attributeOf(assertion, 'ID'));
  if (id === undefined) {
    return null;
  }
  const subject = childrenOf(assertion, 'Subject')[0];
  const confirmations = childrenOf(subject, 'SubjectConfirmation').map((confirmation) => ({
    method: attributeOf(confirmation, 'Method'),
    data: childrenOf(confirmation, 'SubjectConfirmationData').map((entry) => ({
      recipient: attributeOf(entry, 'Recipient'),
      inResponseTo: attributeOf(entry, 'InResponseTo'),
      notBefore: attributeOf(entry, 'NotBefore'),
      notOnOrAfter: attributeOf(entry, 'NotOnOrAfter'),
    })),
  }));
  const deadlines: unknown[] = confirmations.flatMap(({ data }) =>
    data.map(({ notOnOrAfter }) => notOnOrAfter),
  );
  for (const conditions of childrenOf(assertion, 'Conditions')) {
    deadlines.push(attributeOf(conditions, 'NotOnOrAfter'));
  }
  const expiresAt = Math.max(0, ...deadlines.map(timeOf).filter(Number.isFinite));
  const nameIdNode = childrenOf(subject, 'NameID')[0];
  return {
    id,
    // Read from the elements, never from node-saml's merged `profile`: it
    // copies every attribute onto the profile, so an assertion with no
    // `Issuer` or `NameID` element but an attribute of that name would
    // otherwise supply both.
    issuer: textOf(childrenOf(assertion, 'Issuer')[0]),
    nameID: textOf(nameIdNode),
    nameIDFormat: stringOf(attributeOf(nameIdNode, 'Format')),
    sessionIndex: stringOf(attributeOf(childrenOf(assertion, 'AuthnStatement')[0], 'SessionIndex')),
    confirmations,
    expiresAt,
    attributes: attributesOf(assertion),
  };
}

/**
 * Builds the frozen profile `toPrincipal` receives from the signed assertion's
 * own elements, or `null` when it carries no `Issuer` or no `NameID`.
 */
function toSamlProfile(facts: AssertionFacts): SamlProfile | null {
  if (facts.issuer === undefined || facts.nameID === undefined) {
    return null;
  }
  return Object.freeze({
    issuer: facts.issuer,
    nameID: facts.nameID,
    ...(facts.nameIDFormat === undefined ? {} : { nameIDFormat: facts.nameIDFormat }),
    ...(facts.sessionIndex === undefined ? {} : { sessionIndex: facts.sessionIndex }),
    attributes: facts.attributes,
  });
}

/** Store calls whose failure stays visible after the library has caught it. */
interface StoreCalls {
  /** Makes one call, remembering what it threw. */
  call<T>(run: () => Promise<T>): Promise<T>;
  /** The first failure, or `undefined`. */
  failure(): { readonly error: unknown } | undefined;
}

/** Tracks the store calls of one request. */
function trackStoreCalls(): StoreCalls {
  let failure: { readonly error: unknown } | undefined;
  return {
    async call(run) {
      try {
        return await run();
      } catch (error) {
        failure ??= { error };
        throw error;
      }
    },
    failure: () => failure,
  };
}

/** A cache-provider method answering nothing. */
const nothing = (): Promise<null> => Promise.resolve(null);

/** A cache provider that answers nothing; for metadata, which reads no request. */
const INERT_CACHE: SamlCacheProvider = {
  saveAsync: nothing,
  getAsync: nothing,
  removeAsync: nothing,
};

function registerLogin(loaded: LoadedSamlProvider, deps: SamlRouteDeps): void {
  const { provider, SAML } = loaded;
  deps.router.get(
    provider.loginPath,
    flowRoute(async (ctx) => {
      const binding = encodeBase64Url(deps.runtime.randomBytes(BINDING_BYTES));
      const returnTo = safeReturnTo(ctx.query[RETURN_TO_QUERY_PARAM]);
      const store = trackStoreCalls();
      let saved = false;
      // node-saml generates the request id and hands it to `saveAsync`; this
      // adapter turns that into the pending record, with the binding and
      // `returnTo` beside it, in the provider's store.
      const cache: SamlCacheProvider = {
        saveAsync: async (requestId, issuedAt) => {
          const now = deps.runtime.now();
          const request: SamlPendingRequest = {
            requestId,
            provider: provider.name,
            returnTo,
            binding,
            issuedAt,
            expiresAt: now + SAML_PENDING_TTL_MS,
          };
          await store.call(() => provider.store.saveRequest(request, now));
          saved = true;
          return { value: issuedAt, createdAt: now };
        },
        getAsync: nothing,
        removeAsync: nothing,
      };
      let url: string;
      try {
        const saml = new SAML(buildLibraryConfig(provider, cache));
        url = await saml.getAuthorizeUrlAsync('', undefined, {});
      } catch (error) {
        deps.debug?.(
          `auth-plugin: signIn['${provider.name}'] AuthnRequest failed (${describeError(error)})`,
        );
        url = '';
      }
      if (!saved || url === '') {
        const failure = store.failure();
        if (failure !== undefined) {
          reportAuthFailure(ctx.services, `signIn['${provider.name}'].store`, failure.error);
        }
        // Never redirect for a request no store holds: its response could only
        // ever be refused.
        respondWithError(ctx, {
          status: 503,
          title: 'Service Unavailable',
          detail: PROVIDER_UNAVAILABLE_DETAIL,
        });
        return null;
      }
      setBindingCookie(ctx, binding);
      return url;
    }),
  );
}

/** Reads the `SAMLResponse` form field, or `null`. */
async function readSamlResponse(ctx: IRequestContext): Promise<string | null> {
  try {
    const form =
      ctx.request.formData !== undefined
        ? await ctx.request.formData()
        : parseFormBody(await ctx.request.bytes(), ctx.request.headers.get('content-type'));
    const value = form.get('SAMLResponse');
    return typeof value === 'string' && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

/** A short, non-quoting description of a thrown value for the debug log. */
export function describeError(error: unknown): string {
  // The library's messages can quote attacker-supplied values (an audience, an
  // issuer), so control characters are removed and the length capped before
  // the text reaches a log line.
  const text = error instanceof Error ? error.message : 'non-error thrown';
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200);
}

function registerAcs(loaded: LoadedSamlProvider, deps: SamlRouteDeps): void {
  const { provider, SAML } = loaded;
  deps.router.post(
    provider.acsPath,
    flowRoute(async (ctx) => {
      const presented = readBindingCookie(ctx);
      // The binding is single use, like its request — so it is cleared exactly
      // when a pending request is consumed (inside `consume` below), never
      // before. Clearing it on every outcome let a cross-site POST of an empty
      // or junk body to this CSRF-exempt route, carrying the victim's
      // `SameSite=None` cookie, burn the victim's in-flight login (M101c audit).
      const encoded = await readSamlResponse(ctx);
      if (encoded === null) {
        return failWithEvent(provider, ctx, 'assertion-invalid', deps);
      }
      const text = checkedResponseText(encoded);
      if (!text.ok) {
        deps.debug?.(`auth-plugin: signIn['${provider.name}'] response refused (${text.reason})`);
        return failWithEvent(provider, ctx, 'assertion-invalid', deps);
      }

      // The one record this request consumed. Of two concurrent posts of one
      // response, both may pass the library's `getAsync`, but only one
      // `consumeRequest` returns the record, so only one proceeds.
      let captured: SamlPendingRequest | null = null;
      let consumed = false;
      const store = trackStoreCalls();
      // The store did not answer, so nobody knows whether the response is good.
      const storeUnavailable = (error: unknown): FlowOutcome => {
        reportAuthFailure(ctx.services, `signIn['${provider.name}'].store`, error);
        return failWithEvent(provider, ctx, PROVIDER_UNAVAILABLE_DETAIL, deps);
      };
      const consume = async (requestId: string): Promise<SamlPendingRequest | null> => {
        if (!consumed) {
          captured = await store.call(() =>
            provider.store.consumeRequest(requestId, deps.runtime.now()),
          );
          // Only once the store has answered: a failed call consumed nothing we know of.
          consumed = true;
          if (captured !== null) {
            clearBindingCookie(ctx);
          }
        }
        return captured;
      };

      // V8-25 (M101c): the binding is checked BEFORE the request is consumed.
      // `getAsync` peeks the record and, when the presented binding cookie is
      // absent or does not match the record's `binding`, sets `bindingRefused`
      // and returns `null` WITHOUT consuming. The library then throws, and
      // `removeAsync` — which node-saml 5.1.0 calls on its failure path
      // (`lib/saml.js:628` catch, `:803`/`:814` before throwing on an
      // unmatched `InResponseTo`) — returns `null` without consuming while the
      // flag is set. This is load-bearing: without it, a foreign browser's
      // post of a SAML response burns the victim's pending login, because the
      // library's failure-path `removeAsync` consumes the record.
      let bindingRefused = false;

      const cache: SamlCacheProvider = {
        saveAsync: nothing,
        getAsync: async (requestId) => {
          const record = await store.call(() =>
            provider.store.peekRequest(requestId, deps.runtime.now()),
          );
          if (record === null) return null;
          if (presented === null || !bindingMatches(presented, record.binding)) {
            bindingRefused = true;
            return null;
          }
          return record.issuedAt;
        },
        removeAsync: async (requestId) => {
          // After a failed store call the library cleans up too. Consuming the
          // request then would burn a login that is answered 503 and can be retried.
          if (bindingRefused || store.failure() !== undefined) return null;
          return requestId === null ? null : ((await consume(requestId))?.issuedAt ?? null);
        },
      };

      let profile: SamlLibraryProfile | null;
      try {
        const saml: SamlInstance = new SAML(buildLibraryConfig(provider, cache));
        profile = (await saml.validatePostResponseAsync({ SAMLResponse: text.encoded })).profile;
      } catch (error) {
        const failure = store.failure();
        if (failure !== undefined) return storeUnavailable(failure.error);
        // The library has already consumed the request on its failure path, so a
        // response that fails validation cannot be retried against its request —
        // UNLESS the binding was refused: in that case `getAsync` returned
        // `null` without consuming and `removeAsync` was guarded by the flag,
        // so the victim's pending request is still intact.
        if (bindingRefused) {
          deps.debug?.(
            `auth-plugin: signIn['${provider.name}'] response refused (binding, pre-consume)`,
          );
          return failWithEvent(provider, ctx, 'state-invalid', deps);
        }
        deps.debug?.(
          `auth-plugin: signIn['${provider.name}'] response refused (${describeError(error)})`,
        );
        return failWithEvent(provider, ctx, 'assertion-invalid', deps);
      }
      const inResponseTo = profile === null ? undefined : stringOf(profile.inResponseTo);
      if (profile === null || inResponseTo === undefined) {
        // `null` is a NoPassive or logout answer, neither of which signs anyone in.
        return failWithEvent(provider, ctx, 'assertion-invalid', deps);
      }
      // node-saml does not call `removeAsync` on every success path (5.1.0,
      // `lib/saml.js` processValidlySignedAssertionAsync), so consumption is
      // completed here when the library did not perform it.
      let request: SamlPendingRequest | null;
      try {
        request = await consume(inResponseTo);
      } catch (error) {
        return storeUnavailable(error);
      }
      if (request === null) {
        deps.debug?.(`auth-plugin: signIn['${provider.name}'] response refused (request consumed)`);
        return failWithEvent(provider, ctx, 'state-invalid', deps);
      }
      if (request.provider !== provider.name) {
        deps.debug?.(`auth-plugin: signIn['${provider.name}'] response refused (wrong provider)`);
        return failWithEvent(provider, ctx, 'state-invalid', deps);
      }
      if (presented === null || !bindingMatches(presented, request.binding)) {
        // Login CSRF: a valid response posted by a browser that did not start
        // this login.
        deps.debug?.(`auth-plugin: signIn['${provider.name}'] response refused (binding)`);
        return failWithEvent(provider, ctx, 'state-invalid', deps);
      }

      const facts = assertionFacts(profile);
      // node-saml 5.1.0 checks `idpIssuer` only on logout messages, never on an
      // authentication assertion (`lib/saml.js` verifyIssuer), so the signed
      // assertion's own Issuer ELEMENT is bound to the configured IdP here.
      if (facts !== null && facts.issuer !== provider.idp.entityId) {
        deps.debug?.(`auth-plugin: signIn['${provider.name}'] response refused (issuer)`);
        return failWithEvent(provider, ctx, 'assertion-invalid', deps);
      }
      // The response envelope is unsigned when only the assertion is signed, so
      // its InResponseTo alone cannot bind a signed assertion to this login: a
      // captured assertion with no InResponseTo of its own could be re-wrapped
      // in a fresh response for the attacker's own pending request. node-saml
      // compares the two only when both are present, so the binding is
      // required here, inside the signature.
      const now = deps.runtime.now();
      if (
        facts === null ||
        !facts.confirmations.some((confirmation) =>
          isOurConfirmation(confirmation, provider.acsUrl, request.requestId, now),
        )
      ) {
        deps.debug?.(`auth-plugin: signIn['${provider.name}'] response refused (confirmation)`);
        return failWithEvent(provider, ctx, 'assertion-invalid', deps);
      }
      // Held until the assertion can no longer be accepted anyway; the skew is
      // added because the library accepts that long past NotOnOrAfter.
      const retainUntil = Math.max(facts.expiresAt + SAML_CLOCK_SKEW_MS, now + 1);
      let firstUse: boolean;
      try {
        firstUse = await provider.store.claimAssertionId(facts.id, retainUntil, now);
      } catch (error) {
        return storeUnavailable(error);
      }
      if (!firstUse) {
        deps.debug?.(`auth-plugin: signIn['${provider.name}'] response refused (assertion replay)`);
        return failWithEvent(provider, ctx, 'assertion-invalid', deps);
      }

      const samlProfile = toSamlProfile(facts);
      if (samlProfile === null) {
        return failWithEvent(provider, ctx, 'assertion-invalid', deps);
      }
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
          checkedPrincipal(await provider.toPrincipal(samlProfile), source),
        );
      } catch (error) {
        return undecided(error);
      }
      if (principal === null) {
        respondWithError(ctx, {
          status: 403,
          title: 'Forbidden',
          detail: PRINCIPAL_REFUSED_DETAIL,
        });
        reportFailure(deps, ctx, 'principal-refused');
        return null;
      }
      let outcome: SignInOutcome;
      try {
        outcome = await deps.authSessionService.signIn(ctx, principal, {
          methods: ['fed'],
          eventMethod: 'saml',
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
          method: 'saml',
          userId: principal.id,
          ...tenantIdOf(ctx),
        });
      }
      if (outcome.status === 'second-factor-required') {
        return deps.challengePath ?? request.returnTo;
      }
      return request.returnTo;
    }),
  );
}

function registerMetadata(loaded: LoadedSamlProvider, deps: SamlRouteDeps): void {
  const { provider, SAML } = loaded;
  // Built once: the descriptor depends only on configuration.
  let document: Uint8Array | null = null;
  deps.router.get(provider.metadataPath, {
    // The identity provider reads this XML document; it is not an API operation.
    schema: { excludeFromDocument: true },
    handler: (ctx) => {
      if (document === null) {
        const saml = new SAML(buildLibraryConfig(provider, INERT_CACHE));
        document = new TextEncoder().encode(saml.generateServiceProviderMetadata(null));
      }
      return ctx.response.header('Content-Type', SAML_METADATA_CONTENT_TYPE).send(document);
    },
  });
}

/**
 * Registers the three routes of every `saml` provider.
 *
 * @param deps - The router, the loaded providers and the services they need
 */
export function registerSamlRoutes(deps: SamlRouteDeps): void {
  for (const loaded of deps.providers) {
    registerLogin(loaded, deps);
    registerAcs(loaded, deps);
    registerMetadata(loaded, deps);
  }
}
