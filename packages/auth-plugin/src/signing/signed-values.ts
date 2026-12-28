/**
 * The purpose-bound signed-value service behind `CAPABILITIES.SIGNED_VALUES`.
 *
 * A token is `sv1.<kid>.<payload>.<mac>`: four base64url parts, so no JWT
 * verifier parses it. The MAC key is derived per purpose with HKDF, which
 * makes a value signed for one purpose unverifiable for any other.
 *
 * @module
 */
import type {
  IRouteUrls,
  IRuntimeServices,
  ISignedValues,
  SignedValueResult,
  SignRouteOptions,
  SignUrlOptions,
  SignValueOptions,
  VerifyUrlOptions,
  VerifyValueOptions,
} from '@setu-ts/common';
import { describeValueKind } from '@setu-ts/common';
import { decodeBase64Url, encodeBase64Url } from '../utils/base64url.ts';
import { toBuffer } from '../utils/buffer.ts';
import { parseDuration } from '../utils/duration.ts';
import { canonicalTarget, splitSignedUrl } from './signed-url.ts';

/** The token version prefix; a new format gets a new prefix. */
const VERSION = 'sv1';

/** HKDF salt shared by every purpose key and the key id. */
const SALT = 'setu-ts-signed-values-v1';

/** HKDF `info` label for the non-secret key id. */
const INFO_KID = 'setu-ts-signed-values-kid-v1';

/** Length of the key id, in base64url characters (48 bits). */
const KID_LENGTH = 8;

/** The purpose grammar: lowercase, dot and hyphen separated, at most 64 characters. */
const PURPOSE = /^[a-z0-9][a-z0-9.-]{0,63}$/;

/** Purposes with this prefix belong to the framework's own flows. */
export const RESERVED_PURPOSE_PREFIX = 'setu.';

/** The purpose signed route URLs use. */
export const SIGNED_URL_PURPOSE = 'setu.signed-url';

/** The longest lifetime a value may have: 400 days, in milliseconds. */
const MAX_LIFETIME_MS = 400 * 24 * 60 * 60 * 1000;

/** The largest serialized payload, in bytes. */
const MAX_PAYLOAD_BYTES = 4096;

/** The longest token `verify` decodes; anything longer is `malformed` before any crypto. */
const MAX_TOKEN_LENGTH = 8192;

/** How many derived purpose keys are kept per secret. */
const MAX_CACHED_KEYS = 256;

/** One base64url part of a token. */
const PART = /^[A-Za-z0-9_-]+$/;

const encoder = new TextEncoder();

/** One rotation entry: its id and HKDF input key. */
interface RingEntry {
  readonly kid: string;
  readonly ikm: CryptoKey;
  readonly keys: Map<string, Promise<CryptoKey>>;
}

/** The decoded, still unverified, parts of a token. */
interface TokenParts {
  readonly kid: string;
  readonly payload: string;
  readonly mac: Uint8Array;
}

/**
 * Refuses text that is not well-formed UTF-16: a lone surrogate encodes to the
 * replacement character, so two distinct strings could otherwise sign alike.
 */
function assertText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.isWellFormed()) {
    throw new RangeError(
      `signed values: ${label} must be well-formed text; received ${describeValueKind(value)}.`,
    );
  }
  return value;
}

/**
 * Validates a purpose.
 *
 * @param purpose - The purpose to check
 * @param allowReserved - Whether the framework's `setu.` prefix is allowed
 * @throws {RangeError} For a malformed or reserved purpose
 */
function assertPurpose(purpose: unknown, allowReserved: boolean): string {
  if (typeof purpose !== 'string' || !PURPOSE.test(purpose)) {
    throw new RangeError(
      'signed values: a purpose is lowercase letters, digits, dots and hyphens, ' +
        'starting with a letter or digit, at most 64 characters; received ' +
        `${describeValueKind(purpose)}.`,
    );
  }
  if (!allowReserved && purpose.startsWith(RESERVED_PURPOSE_PREFIX)) {
    throw new RangeError(
      `signed values: the '${RESERVED_PURPOSE_PREFIX}' purpose prefix is reserved for the framework.`,
    );
  }
  return purpose;
}

/**
 * Converts a lifetime to milliseconds.
 *
 * @param expiresIn - A duration string or a number of seconds
 * @returns The lifetime in milliseconds
 * @throws {RangeError} Unless positive, finite and at most 400 days
 */
export function lifetimeMs(expiresIn: unknown): number {
  let ms: number;
  try {
    if (typeof expiresIn !== 'string' && typeof expiresIn !== 'number') throw new Error();
    ms = parseDuration(expiresIn);
  } catch {
    throw new RangeError(
      "signed values: expiresIn must be a duration such as '15m', '1h' or '7d', or a number " +
        `of seconds; received ${describeValueKind(expiresIn)}.`,
    );
  }
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_LIFETIME_MS) {
    throw new RangeError(
      `signed values: expiresIn must be positive and at most 400 days; received ${describeValueKind(expiresIn)}.`,
    );
  }
  return ms;
}

/** Joins the signed text and the binding with a NUL; the signed text is base64url and holds none. */
function macInput(signed: string, bind: string): Uint8Array {
  const head = encoder.encode(signed);
  const tail = encoder.encode(bind);
  const out = new Uint8Array(head.length + 1 + tail.length);
  out.set(head, 0);
  out.set(tail, head.length + 1);
  return out;
}

/** Splits a token into its parts, or `undefined` when it is not shaped like one. */
function parseToken(token: unknown): TokenParts | undefined {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return undefined;
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== VERSION) return undefined;
  const [, kid, payload, mac] = parts as [string, string, string, string];
  if (kid.length !== KID_LENGTH || ![kid, payload, mac].every((part) => PART.test(part))) {
    return undefined;
  }
  let macBytes: Uint8Array;
  try {
    macBytes = decodeBase64Url(mac);
  } catch {
    return undefined;
  }
  return macBytes.length === 32 ? { kid, payload, mac: macBytes } : undefined;
}

/**
 * Decodes a payload. A payload whose MAC verified was written by `sign`, so a
 * failure here means a key was reused outside this service.
 */
function decodePayload(payload: string): { readonly v: unknown; readonly e: number } | undefined {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(decodeBase64Url(payload)));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    const expires = record['e'];
    if (typeof expires !== 'number' || !Number.isSafeInteger(expires)) return undefined;
    return { v: record['v'], e: expires };
  } catch {
    return undefined;
  }
}

/**
 * The `ISignedValues` implementation.
 *
 * @since 0.14.0
 */
export class SignedValuesService implements ISignedValues {
  readonly #runtime: Pick<IRuntimeServices, 'subtle' | 'now'>;
  readonly #secrets: readonly string[];
  /**
   * Resolves the route-URL capability on demand: it is registered when the
   * application starts, after this service is constructed during a plugin's
   * `register()`.
   */
  readonly #routeUrls: (() => IRouteUrls) | undefined;
  #ring: Promise<readonly RingEntry[]> | undefined;

  /**
   * @param runtime - Web Crypto and the clock
   * @param secrets - The rotation list; index 0 signs, every entry verifies
   * @param routeUrls - Resolves the named-route builder for `signRoute`
   */
  constructor(
    runtime: Pick<IRuntimeServices, 'subtle' | 'now'>,
    secrets: readonly string[],
    routeUrls?: () => IRouteUrls,
  ) {
    this.#runtime = runtime;
    this.#secrets = secrets;
    this.#routeUrls = routeUrls;
  }

  /** @inheritdoc */
  async sign<T>(purpose: string, value: T, options: SignValueOptions): Promise<string> {
    return await this.signReserved(assertPurpose(purpose, false), value, options);
  }

  /** @inheritdoc */
  async verify<T>(
    purpose: string,
    token: string,
    options?: VerifyValueOptions,
  ): Promise<SignedValueResult<T>> {
    return await this.verifyReserved<T>(assertPurpose(purpose, false), token, options);
  }

  /**
   * Signs for any valid purpose, the reserved `setu.` ones included. For the
   * framework's own flows; not on the public interface.
   *
   * @param purpose - The purpose
   * @param value - A JSON-serializable value
   * @param options - Lifetime and binding
   * @returns The token
   */
  async signReserved<T>(purpose: string, value: T, options: SignValueOptions): Promise<string> {
    assertPurpose(purpose, true);
    const bind = options.bind === undefined ? '' : assertText(options.bind, 'bind');
    const ms = lifetimeMs(options.expiresIn);
    // Rounded UP to the whole second the token carries, so a token lives at
    // least its lifetime (a sub-second one included) and at most a second more.
    const expiresAt = Math.ceil((this.#runtime.now() + ms) / 1000);
    const json = JSON.stringify({ v: value, e: expiresAt });
    const bytes = encoder.encode(json);
    if (bytes.length > MAX_PAYLOAD_BYTES) {
      throw new RangeError(
        `signed values: the value serializes to more than ${MAX_PAYLOAD_BYTES} bytes.`,
      );
    }
    const [current] = await this.#entries();
    const entry = current as RingEntry;
    const signed = `${VERSION}.${entry.kid}.${encodeBase64Url(bytes)}`;
    const key = await this.#purposeKey(entry, purpose);
    const mac = await this.#runtime.subtle.sign('HMAC', key, toBuffer(macInput(signed, bind)));
    return `${signed}.${encodeBase64Url(new Uint8Array(mac))}`;
  }

  /**
   * Verifies for any valid purpose, the reserved ones included.
   *
   * @param purpose - The purpose
   * @param token - The token
   * @param options - The binding
   * @returns The outcome
   */
  async verifyReserved<T>(
    purpose: string,
    token: string,
    options?: VerifyValueOptions,
  ): Promise<SignedValueResult<T>> {
    assertPurpose(purpose, true);
    const bind = options?.bind === undefined ? '' : assertText(options.bind, 'bind');
    const parts = parseToken(token);
    if (parts === undefined) return { ok: false, reason: 'malformed' };
    const entry = (await this.#entries()).find((candidate) => candidate.kid === parts.kid);
    if (entry === undefined) return { ok: false, reason: 'invalid' };
    const key = await this.#purposeKey(entry, purpose);
    const signed = `${VERSION}.${parts.kid}.${parts.payload}`;
    // Web Crypto's HMAC verify compares in constant time.
    const valid = await this.#runtime.subtle.verify(
      'HMAC',
      key,
      toBuffer(parts.mac),
      toBuffer(macInput(signed, bind)),
    );
    if (!valid) return { ok: false, reason: 'invalid' };
    const payload = decodePayload(parts.payload);
    if (payload === undefined) return { ok: false, reason: 'malformed' };
    const expiresAt = payload.e * 1000;
    if (expiresAt <= this.#runtime.now()) return { ok: false, reason: 'expired' };
    return { ok: true, value: payload.v as T, expiresAt };
  }

  /**
   * Reads a token's value WITHOUT verifying it, so a flow can load the record
   * whose state the token is bound to. Never trust the result beyond a lookup key.
   *
   * @param token - The token
   * @returns The unverified value, or `undefined` when the token is not shaped like one
   */
  peek(token: string): unknown {
    const parts = parseToken(token);
    return parts === undefined ? undefined : decodePayload(parts.payload)?.v;
  }

  /** @inheritdoc */
  async signUrl(target: string, options: SignUrlOptions): Promise<string> {
    if (typeof target !== 'string' || !target.startsWith('/') || target.startsWith('//')) {
      throw new RangeError(
        `signed values: signUrl takes an origin-relative path such as /files/7; received ${describeValueKind(target)}.`,
      );
    }
    const origin = options.origin === undefined ? '' : assertOrigin(options.origin);
    const split = splitSignedUrl(target);
    if (split === undefined || split.signature !== undefined) {
      throw new RangeError(
        "signed values: signUrl's target must be a valid path without a 'signature' parameter.",
      );
    }
    const canonical = canonicalTarget(split);
    const token = await this.signReserved(SIGNED_URL_PURPOSE, null, {
      expiresIn: options.expiresIn,
      bind: urlBinding(options.tenant, origin, canonical, options.method, true),
    });
    const separator = split.query.length === 0 ? '?' : '&';
    return `${origin}${canonical}${separator}signature=${token}`;
  }

  /** @inheritdoc */
  async signRoute(
    name: string,
    params: Readonly<Record<string, string>>,
    options: SignRouteOptions,
  ): Promise<string> {
    const routeUrls = this.#routeUrls;
    if (routeUrls === undefined) {
      throw new Error(
        'signed values: signRoute needs the route-urls capability, which this signer was not given.',
      );
    }
    const urls = routeUrls();
    // Built first: an unknown name throws urlFor's TypeError, and an invalid
    // parameter (missing, empty, dot segment) is refused before anything is signed.
    const target = urls.urlFor(name, params, options.query);
    const routeMethod = urls.methodFor(name);
    if (routeMethod === 'HEAD') {
      throw new TypeError(
        'signed values: signRoute cannot sign a HEAD route. Name and sign the GET route to verify the link on HEAD.',
      );
    }
    const requested = options.method === undefined ? routeMethod : options.method.toUpperCase();
    if (requested !== routeMethod) {
      throw new TypeError(
        `signed values: route '${name}' is ${routeMethod}; signRoute cannot bind its link to ${requested}.`,
      );
    }
    return await this.signUrl(target, {
      expiresIn: options.expiresIn,
      method: routeMethod,
      ...(options.origin === undefined ? {} : { origin: options.origin }),
      ...(options.tenant === undefined ? {} : { tenant: options.tenant }),
    });
  }

  /** @inheritdoc */
  async verifyUrl(url: string, options?: VerifyUrlOptions): Promise<SignedValueResult<null>> {
    const origin = options?.origin === undefined ? '' : assertOrigin(options.origin);
    const split = typeof url === 'string' ? splitSignedUrl(url) : undefined;
    if (split?.signature === undefined) return { ok: false, reason: 'malformed' };
    // An absolute URL bound to an origin must be ON that origin: the signature covers only the
    // path and query, so a swapped host would otherwise verify.
    if (origin !== '' && split.origin !== undefined && split.origin !== origin) {
      return { ok: false, reason: 'invalid' };
    }
    // A tenant id that is not well-formed text cannot have been signed for: answer, do not throw,
    // so a guard behind a lenient tenant resolver refuses with 403 rather than 500.
    let bind: string;
    try {
      bind = urlBinding(options?.tenant, origin, canonicalTarget(split), options?.method, false);
    } catch {
      return { ok: false, reason: 'invalid' };
    }
    const result = await this.verifyReserved<unknown>(SIGNED_URL_PURPOSE, split.signature, {
      bind,
    });
    return result.ok ? { ok: true, value: null, expiresAt: result.expiresAt } : result;
  }

  /** Derives the rotation ring once. */
  #entries(): Promise<readonly RingEntry[]> {
    this.#ring ??= Promise.all(
      this.#secrets.map(async (secret) => {
        const subtle = this.#runtime.subtle;
        const ikm = await subtle.importKey('raw', toBuffer(encoder.encode(secret)), 'HKDF', false, [
          'deriveKey',
          'deriveBits',
        ]);
        const bits = await subtle.deriveBits(hkdf(INFO_KID), ikm, 48);
        const kid = encodeBase64Url(new Uint8Array(bits)).slice(0, KID_LENGTH);
        return { kid, ikm, keys: new Map<string, Promise<CryptoKey>>() };
      }),
    ).catch((error: unknown) => {
      // A failed derivation is not cached: the next call tries again, while
      // concurrent callers still share the one attempt in flight.
      this.#ring = undefined;
      throw error;
    });
    return this.#ring;
  }

  /** The HMAC key for one secret and purpose, cached with a bound. */
  #purposeKey(entry: RingEntry, purpose: string): Promise<CryptoKey> {
    const cached = entry.keys.get(purpose);
    if (cached !== undefined) return cached;
    if (entry.keys.size >= MAX_CACHED_KEYS) {
      const oldest = entry.keys.keys().next().value as string;
      entry.keys.delete(oldest);
    }
    const derived = this.#runtime.subtle.deriveKey(
      hkdf(`purpose:${purpose}`),
      entry.ikm,
      { name: 'HMAC', hash: 'SHA-256', length: 256 },
      false,
      ['sign', 'verify'],
    );
    const settled = derived.catch((error: unknown) => {
      // A failed derivation is not cached either: the next call derives again.
      if (entry.keys.get(purpose) === settled) entry.keys.delete(purpose);
      throw error;
    });
    entry.keys.set(purpose, settled);
    return settled;
  }
}

/** An HTTP method token: ASCII letters only, checked before upper-casing. */
const METHOD = /^[A-Za-z]{1,16}$/;

/**
 * The method a signed URL is bound to (M147 D18): ASCII letters, upper-cased, `GET` when omitted.
 * A request's `HEAD` reads as `GET`, since it asks for what a `GET` link would return; signing a
 * link FOR `HEAD` is refused, because that link would then also download the body with `GET`.
 *
 * @param method - The method, as given
 * @param signing - Whether a link is being signed (`HEAD` refused) or a request verified
 * @returns The bound method
 * @throws {RangeError} For anything that is not a method token, or `HEAD` when signing
 */
function urlMethod(method: unknown, signing: boolean): string {
  if (method === undefined) return 'GET';
  // Checked before upper-casing: `toUpperCase` maps some non-ASCII letters to ASCII ones.
  if (typeof method !== 'string' || !METHOD.test(method)) {
    throw new RangeError(
      `signed values: method must be an HTTP method such as GET or DELETE; received ${describeValueKind(method)}.`,
    );
  }
  const upper = method.toUpperCase();
  if (upper !== 'HEAD') return upper;
  if (signing) {
    throw new RangeError(
      'signed values: sign a GET link for HEAD requests; a HEAD link would also accept GET.',
    );
  }
  return 'GET';
}

/**
 * What a signed URL binds: the method (M147 D18), the tenant (D14), the origin and the canonical
 * target, encoded as a JSON array so no text can shift from one part into another. A URL signed
 * for one method or tenant, or for no tenant, never verifies for another.
 *
 * @throws {RangeError} For a tenant that is not non-empty, well-formed text, or a bad method
 */
function urlBinding(
  tenant: unknown,
  origin: string,
  canonical: string,
  method: unknown,
  signing: boolean,
): string {
  if (tenant !== undefined && assertText(tenant, 'tenant') === '') {
    throw new RangeError('signed values: tenant must be non-empty, well-formed text.');
  }
  return JSON.stringify([urlMethod(method, signing), tenant ?? null, origin, canonical]);
}

/** HKDF parameters for one `info` label. */
function hkdf(info: string): HkdfParams {
  return {
    name: 'HKDF',
    hash: 'SHA-256',
    salt: toBuffer(encoder.encode(SALT)),
    info: toBuffer(encoder.encode(info)),
  };
}

/**
 * Validates an origin: `scheme://host[:port]` exactly as `URL#origin` writes it.
 *
 * @throws {RangeError} For anything else
 */
function assertOrigin(origin: unknown): string {
  let parsed: URL | undefined;
  try {
    parsed = typeof origin === 'string' ? new URL(origin) : undefined;
  } catch {
    parsed = undefined;
  }
  if (parsed === undefined || parsed.origin === 'null' || parsed.origin !== origin) {
    throw new RangeError(
      "signed values: origin must be a scheme, host and optional port, such as 'https://app.example'.",
    );
  }
  return origin;
}
