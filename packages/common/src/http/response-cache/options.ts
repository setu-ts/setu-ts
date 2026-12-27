/**
 * Checks on what an application gives a response cache: its lists, its callbacks and what they
 * answer, and cache keys.
 *
 * @module
 */
import { callbackAnswers, describeValueKind, optionChecks } from '../../checks.ts';
import type { IRequestContext } from '../../http.ts';
import type { ResponseCacheVaryValue } from './keys.ts';

/** The callbacks and lists the response caches have in common. */
export interface ResponseCacheOptions {
  /** Names the response. */
  readonly key?:
    ((ctx: IRequestContext) => string | undefined | Promise<string | undefined>) | undefined;
  /** Further values that tell responses apart. */
  readonly vary?:
    ((ctx: IRequestContext) => readonly unknown[] | Promise<readonly unknown[]>) | undefined;
  /** Whether a request skips the cache. */
  readonly bypass?: ((ctx: IRequestContext) => boolean | Promise<boolean>) | undefined;
  /** The statuses worth storing. */
  readonly cacheableStatuses?: readonly number[] | undefined;
  /** The cookies that make a request credentialed. */
  readonly credentialCookies?: readonly string[] | undefined;
  /** Further request headers that do. */
  readonly credentialHeaders?: readonly string[] | undefined;
}

/** The options after their checks. The functions ask the application's callbacks. */
export interface ResponseCacheRules {
  /** The statuses worth storing; `[200]` when none were given. */
  readonly cacheableStatuses: readonly number[];
  /** The cookies that make a request credentialed; `undefined` for any cookie. */
  readonly credentialCookies: readonly string[] | undefined;
  /** Further request headers that do. */
  readonly credentialHeaders: readonly string[];
  /** Whether the application named its own `key` callback. */
  readonly customKey: boolean;
  /**
   * Asks `bypass`. No answer means no. An answer that is no boolean skips the cache, with one
   * warning.
   *
   * @param ctx - The request
   * @param warn - Where the warning goes, if there is a logger
   */
  bypass(ctx: IRequestContext, warn?: (message: string) => void): Promise<boolean>;
  /**
   * Asks `key`.
   *
   * @param ctx - The request
   * @returns The key, or `undefined` when the callback gave none
   * @throws {TypeError} When the answer is neither text nor `undefined`, or is blank
   */
  key(ctx: IRequestContext): Promise<string | undefined>;
  /**
   * Asks `vary`.
   *
   * @param ctx - The request
   * @returns The values, or `undefined` without the callback
   * @throws {TypeError} When the answer is no list of text, numbers, booleans or `undefined`
   */
  vary(ctx: IRequestContext): Promise<readonly ResponseCacheVaryValue[] | undefined>;
}

/** What a `Cookie` header can hold as a name. */
const COOKIE_NAME = /^[^\s\p{Cc};,=]+$/u;

/** A header name (RFC 9110 §5.6.2). */
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Checks the options the response caches share, when the middleware is made.
 *
 * @param owner - The package that received them, for the messages
 * @param options - The options as given
 * @returns The lists, and functions that ask the callbacks and check the answers
 * @throws {TypeError} When an option has the wrong type, or a list holds something that is no
 *   cookie or header name
 * @throws {RangeError} When a status is no whole number from 100 to 599
 * @since 0.15.0
 */
export function responseCacheRules(
  owner: string,
  options: ResponseCacheOptions = {},
): ResponseCacheRules {
  const checks = optionChecks(owner);
  checks.required.object('options', options);
  const names = (option: 'credentialCookies' | 'credentialHeaders', name: RegExp, what: string) => {
    const list = checks.textList(option, options[option]);
    const wrong = list?.findIndex((entry) => !name.test(entry)) ?? -1;
    if (wrong === -1) return list;
    throw new TypeError(`${owner}: '${option}[${wrong}]' must be ${what}, without its value.`);
  };
  const keyOf = checks.func('key', options.key)?.bind(options);
  const varyOf = checks.func('vary', options.vary)?.bind(options);
  const bypassOf = checks.func('bypass', options.bypass)?.bind(options);
  let warn: ((message: string) => void) | undefined;
  const bypassAnswers = callbackAnswers(owner, 'bypass', () =>
    warn === undefined ? undefined : { warn, debug: () => {} },
  );
  const keyAnswers = callbackAnswers(owner, 'key');

  return {
    cacheableStatuses: checks.numberList('cacheableStatuses', options.cacheableStatuses, {
      min: 100,
      max: 599,
      integer: true,
    }) ?? [200],
    credentialCookies: names('credentialCookies', COOKIE_NAME, 'a cookie name'),
    credentialHeaders: names('credentialHeaders', HEADER_NAME, 'a header name') ?? [],
    customKey: keyOf !== undefined,
    async bypass(ctx, log) {
      const answer: unknown = await bypassOf?.(ctx);
      // The logger belongs to this request; nothing runs between the two lines.
      warn = log;
      return bypassAnswers.yesNo(answer, true, false);
    },
    async key(ctx) {
      const answer: unknown = await keyOf?.(ctx);
      return answer === undefined ? undefined : keyAnswers.text(answer);
    },
    async vary(ctx) {
      if (varyOf === undefined) return undefined;
      const answer: unknown = await varyOf(ctx);
      if (!Array.isArray(answer)) {
        throw new TypeError(
          `${owner}: 'vary' callback must return a list; received ${describeValueKind(answer)}.`,
        );
      }
      return varyValues(answer, `${owner}: 'vary' callback`);
    },
  };
}

/**
 * Checks the values of a `vary` list.
 *
 * @param values - The list
 * @param label - What gave the list, for the message
 * @returns A copy of the list
 * @throws {TypeError} When an entry is anything else
 * @since 0.15.0
 */
export function varyValues(
  values: readonly unknown[],
  label: string,
): readonly ResponseCacheVaryValue[] {
  // `Array.from` reads the holes of a sparse list as `undefined`.
  const list = Array.from(values);
  // Every wrong entry is described, so that no refused promise is left unread.
  const [wrong] = list.filter((value) => !isVaryValue(value)).map(describeValueKind);
  if (wrong !== undefined) {
    throw new TypeError(`${label} must hold text, numbers or booleans; received ${wrong}.`);
  }
  return list as readonly ResponseCacheVaryValue[];
}

function isVaryValue(value: unknown): value is ResponseCacheVaryValue {
  return value === undefined || ['string', 'number', 'boolean'].includes(typeof value);
}

/**
 * Refuses a cache key that is no text, or blank.
 *
 * @param key - The key a caller passed
 * @throws {TypeError} When it is no string, or holds only white space
 * @since 0.15.0
 */
export function checkCacheKey(key: unknown): asserts key is string {
  if (typeof key === 'string' && key.trim() !== '') return;
  throw new TypeError(`a cache key must be non-blank text; received ${describeValueKind(key)}.`);
}
