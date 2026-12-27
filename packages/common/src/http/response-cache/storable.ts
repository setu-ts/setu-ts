/**
 * Which responses may be stored, and which callers a stored one may be served to.
 *
 * | Caller         | is served, and its response is stored, when                               |
 * | -------------- | ------------------------------------------------------------------------- |
 * | `none`         | always                                                                    |
 * | `cookies`      | `Vary` names no credential field                                          |
 * | `credentialed` | `Vary` names no credential field, and `Cache-Control` says `public`       |
 *
 * Credential fields are `Cookie`, `Authorization`, `X-API-Key` and the names in the
 * `credentialHeaders` option. A response that says `private`, `no-store` or `no-cache` is stored
 * for nobody.
 *
 * @module
 */
import { cacheControlDirectives } from '../../cache-control.ts';
import { credentialFields } from './caller.ts';
import type { RequestCredential } from './caller.ts';
import { varyNames } from './keys.ts';

/**
 * The fields of the original response that decide who may see it. A stored entry keeps them apart
 * from the headers it replays.
 * @since 0.15.0
 */
export interface ResponseJudgement {
  /** The complete `Vary` value of the original response. */
  readonly vary: string | null;
  /** Its complete `Cache-Control` value. */
  readonly cacheControl: string | null;
}

/**
 * Reads the {@linkcode ResponseJudgement} of a response.
 *
 * @param headers - The response headers
 * @param cookieDependent - Whether a component flagged the response as depending on cookies
 *   (`COOKIE_DEPENDENT_RESPONSE_STATE_KEY`); it is then judged as if `Vary` named `Cookie`
 * @returns The fields that decide who may see it
 * @since 0.15.0
 */
export function judgeResponse(headers: Headers, cookieDependent = false): ResponseJudgement {
  const vary = headers.get('vary');
  const names = varyNames(vary);
  const addCookie = cookieDependent && names !== '*' && !names.includes('cookie');
  return {
    vary: addCookie ? (vary === null ? 'Cookie' : `${vary}, Cookie`) : vary,
    cacheControl: headers.get('cache-control'),
  };
}

/**
 * Whether a response may be served to a request, asked at the lookup about a stored entry and
 * after the handler about the live response.
 *
 * @param judgement - The response's deciding fields
 * @param credential - What the request carries
 * @param credentialHeaders - The `credentialHeaders` option
 * @returns `true` when this caller may see it
 * @since 0.15.0
 */
export function servableTo(
  judgement: ResponseJudgement,
  credential: RequestCredential,
  credentialHeaders?: readonly string[],
): boolean {
  if (credential === 'none') return true;
  const names = varyNames(judgement.vary);
  const fields = credentialFields(credentialHeaders);
  if (names === '*' || names.some((name) => fields.has(name))) return false;
  if (credential === 'cookies') return true;
  const directives = directivesOf(judgement.cacheControl);
  return directives?.includes('public') === true && !isPrivate(directives);
}

/**
 * Why a response is not stored.
 * @since 0.15.0
 */
export type ResponseStoreRefusal =
  /** The body is a live stream. */
  | 'streaming'
  /** The status is outside the configured list. */
  | 'status'
  /** The response sets a cookie. */
  | 'set-cookie'
  /** A component marked the response as one visitor's. */
  | 'per-visitor'
  /** The check of who the caller is failed, so the response may be an answer to that failure. */
  | 'authentication-failed'
  /** `Vary: *`: no request can be known to match. */
  | 'vary-star'
  /** `Cache-Control` says `private` or `no-store`, or cannot be read. */
  | 'private'
  /** `Cache-Control` says `no-cache`. */
  | 'no-cache'
  /** The response is stale at once. */
  | 'stale'
  /** The caller carries a credential, and the response is not marked for everyone. */
  | 'credential'
  /** The tenant changed after the lookup. */
  | 'tenant'
  /** The locale changed after the lookup. */
  | 'locale';

/** What the key of a response was built from. */
export interface ResponseScope {
  /** The resolved tenant id. */
  readonly tenant: string | undefined;
  /** The resolved locale. */
  readonly locale: string | undefined;
}

/** What {@linkcode assessStorable} decides from; everything is read after the handler ran. */
export interface StorableInput {
  /** Whether the body is a live stream. */
  readonly streaming: boolean;
  /** The response status. */
  readonly status: number;
  /** The statuses that may be stored. */
  readonly cacheableStatuses: readonly number[];
  /** The response headers. */
  readonly headers: Headers;
  /** The response's deciding fields. */
  readonly judgement: ResponseJudgement;
  /** Whether a component marked the response as one visitor's. */
  readonly perVisitor: boolean;
  /**
   * Whether the check of who the caller is failed (`AUTHENTICATION_FAILURE_STATE_KEY` is set).
   * Such a response is stored for nobody.
   */
  readonly authenticationFailed: boolean;
  /** How long the response stays fresh, from `freshnessSeconds`. */
  readonly freshSeconds: number | undefined;
  /** What the request carries by now. */
  readonly credential: RequestCredential;
  /** The `credentialHeaders` option. */
  readonly credentialHeaders?: readonly string[] | undefined;
  /** The tenant and locale the key was built from. */
  readonly before: ResponseScope;
  /** The tenant and locale the handler ended with. */
  readonly after: ResponseScope;
}

/**
 * Lists every reason not to store a response.
 *
 * @param input - The response and its request, as they are after the handler
 * @returns The reasons; empty when the response may be stored
 * @since 0.15.0
 */
export function assessStorable(input: StorableInput): readonly ResponseStoreRefusal[] {
  const { headers, judgement, before, after } = input;
  const directives = directivesOf(judgement.cacheControl);
  const reasons: [ResponseStoreRefusal, boolean][] = [
    ['streaming', input.streaming],
    ['status', !input.cacheableStatuses.includes(input.status)],
    ['set-cookie', headers.has('set-cookie')],
    ['per-visitor', input.perVisitor],
    ['authentication-failed', input.authenticationFailed],
    ['vary-star', varyNames(judgement.vary) === '*'],
    ['private', isPrivate(directives)],
    ['no-cache', directives?.includes('no-cache') === true],
    ['stale', input.freshSeconds !== undefined && input.freshSeconds <= 0],
    ['credential', !servableTo(judgement, input.credential, input.credentialHeaders ?? [])],
    ['tenant', before.tenant !== after.tenant],
    ['locale', before.locale !== after.locale],
  ];
  return reasons.filter(([, applies]) => applies).map(([reason]) => reason);
}

/** The directive names of a header value: none for an absent one, `undefined` for a malformed one. */
function directivesOf(cacheControl: string | null): readonly string[] | undefined {
  return cacheControl === null ? [] : cacheControlDirectives(cacheControl);
}

/** Whether the directives keep a response to one visitor; a malformed value does. */
function isPrivate(directives: readonly string[] | undefined): boolean {
  return (
    directives === undefined || directives.includes('private') || directives.includes('no-store')
  );
}
