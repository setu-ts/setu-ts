/**
 * The rules for storing HTTP responses and serving them again, shared by `cacheMiddleware`
 * (`@setu-ts/cache-plugin`) and `cacheApiMiddleware` (`@setu-ts/cloudflare-plugin`). Pure
 * functions: no store, no timer, no clock.
 *
 * Most applications use one of the two middlewares. Use this module to write a response cache for
 * another store that treats callers, `Vary` and lifetimes the same way.
 *
 * @module
 */
export { requestCredential } from './caller.ts';
export type { RequestCredential, RequestCredentialInput } from './caller.ts';
export { ageSeconds, freshnessSeconds, initialAgeSeconds } from './freshness.ts';
export { headerDifference, mergeStoredHeaders, SINGLE_RESPONSE_HEADERS } from './headers.ts';
export type { StoredHeader } from './headers.ts';
export { isResponseCacheKey, responseCacheKey, variantKey, varyNames } from './keys.ts';
export type { ResponseCacheKeyInput, ResponseCacheVaryValue } from './keys.ts';
export { checkCacheKey, responseCacheRules, varyValues } from './options.ts';
export type { ResponseCacheOptions, ResponseCacheRules } from './options.ts';
export { assessStorable, judgeResponse, servableTo } from './storable.ts';
export type {
  ResponseJudgement,
  ResponseScope,
  ResponseStoreRefusal,
  StorableInput,
} from './storable.ts';
