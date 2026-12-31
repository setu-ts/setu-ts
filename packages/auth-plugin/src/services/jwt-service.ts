/**
 * JWT service implementation using Web Crypto.
 *
 * @module
 */

import type { IJwtService, JwtSignOptions } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';
import { decodeBase64Url, encodeBase64Url } from '../utils/base64url.ts';
import { toBuffer } from '../utils/buffer.ts';
import { pemToDer } from '../utils/pem.ts';
import { parseDuration } from '../utils/duration.ts';
import { MIN_RSA_BITS, rsaKeyBits } from '../utils/rsa-size.ts';
import { validateJwtSecrets } from '../secret/jwt-secret.ts';
import type { JwtKey } from '../secret/jwt-secret.ts';
import { AuthPluginConfigurationError } from '../errors.ts';

/**
 * Internal options for JWT service construction.
 */
interface JwtServiceOptions {
  readonly secret?: string | Uint8Array | readonly (string | Uint8Array)[];
  readonly privateKey?: string;
  readonly publicKey?: string;
  readonly algorithm: 'HS256' | 'RS256';
  readonly expectedAudience?: string;
  readonly expectedIssuer?: string;
}

/** The lifetime of a token signed without one. */
export const DEFAULT_TOKEN_LIFETIME = '15m';

/** The claims that hold a time, in seconds since the epoch. */
const TIME_CLAIMS = ['exp', 'nbf', 'iat'] as const;

/** Whether a claim that is present is a time a comparison can use. */
function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** The claims that name somebody or something. */
const NAMING_CLAIMS = ['sub', 'iss', 'jti'] as const;

/** Whether a claim that is present is a name: the rule for a user's `id`. */
function isName(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/**
 * Refuses a payload whose registered claims no verifier could use. Such a token
 * would be signed without complaint and then refused on every request.
 */
function checkClaims(payload: Readonly<Record<string, unknown>>): void {
  for (const claim of TIME_CLAIMS) {
    if (payload[claim] !== undefined && !isTime(payload[claim])) {
      throw new TypeError(`jwt.sign: the payload's ${claim} must be a finite number of seconds`);
    }
  }
  for (const claim of NAMING_CLAIMS) {
    const value = payload[claim];
    if (value !== undefined && !isName(value)) {
      const remedy = typeof value === 'number' ? ', like String(user.id)' : '';
      throw new TypeError(`jwt.sign: the payload's ${claim} must be a non-empty string${remedy}`);
    }
  }
  const audience = payload.aud;
  const names: readonly unknown[] = Array.isArray(audience) ? Array.from(audience) : [audience];
  if (audience !== undefined && (names.length === 0 || !names.every(isName))) {
    throw new TypeError("jwt.sign: the payload's aud must be a non-empty string or a list of them");
  }
}

/** Reads a decoded JSON part that must be an object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The value `sign` writes for `aud` or `iss`: the option, else the service's own.
 *
 * @throws {TypeError} When the option is present but blank, which would leave the
 *   token without the restriction the caller asked for
 */
function namedParty(
  options: JwtSignOptions | undefined,
  member: 'audience' | 'issuer',
  fallback: string | undefined,
): string | undefined {
  if (options === undefined || !Object.hasOwn(options, member)) return fallback;
  const value: unknown = options[member];
  if (!isName(value) || value.trim() === '') {
    throw new TypeError(`jwt.sign: ${member} must be a non-empty string, or left out`);
  }
  return value;
}

/**
 * The seconds a new token lives, or `undefined` for one that never ends.
 *
 * @throws {TypeError} When the lifetime cannot be used, or the payload has its own `exp` too
 */
function lifetimeSeconds(
  payload: Readonly<Record<string, unknown>>,
  options: JwtSignOptions | undefined,
): number | undefined {
  const ownExpiry = payload.exp !== undefined;
  if (options === undefined || !Object.hasOwn(options, 'expiresIn')) {
    return ownExpiry ? undefined : parseDuration(DEFAULT_TOKEN_LIFETIME) / 1000;
  }
  if (ownExpiry) {
    throw new TypeError('jwt.sign: give expiresIn or a payload exp, not both');
  }
  const expiresIn: unknown = options.expiresIn;
  if (expiresIn === 'never') return undefined;
  let ms = 0;
  if (typeof expiresIn === 'string') {
    try {
      ms = parseDuration(expiresIn);
    } catch {
      // Refused below, with the option's name.
    }
  }
  if (ms < 1000) {
    throw new TypeError(
      "jwt.sign: expiresIn must be a duration of at least one second, like '15m' or '7d', or " +
        "'never'; leave it out for 15 minutes",
    );
  }
  return Math.floor(ms / 1000);
}

/**
 * JWT service implementing IJwtService using Web Crypto (HS256/RS256).
 */
export class JwtService implements IJwtService {
  private readonly runtime: IRuntimeServices;
  private readonly options: JwtServiceOptions;
  /** HS256 keys, copied at construction: index 0 signs, every entry verifies. */
  private readonly secrets: readonly JwtKey[];
  private cachedSignKey?: CryptoKey;
  private cachedVerifyKey?: CryptoKey;
  private cachedHmacKeys?: readonly CryptoKey[];

  constructor(runtime: IRuntimeServices, options: JwtServiceOptions) {
    this.runtime = runtime;
    this.options = options;

    if (options.algorithm === 'HS256') {
      this.secrets = validateJwtSecrets(options.secret, 'jwt.secret');
    } else {
      this.secrets = [];
    }
    if (options.algorithm === 'RS256' && (!options.privateKey || !options.publicKey)) {
      throw new Error('RS256 requires both private and public keys');
    }
  }

  /**
   * Imports one RS256 key and checks its size.
   *
   * @throws {AuthPluginConfigurationError} When the key cannot be read or is too small;
   *   names the option
   */
  private async importRsaKey(option: 'privateKey' | 'publicKey'): Promise<CryptoKey> {
    const isPrivate = option === 'privateKey';
    let key: CryptoKey;
    try {
      const der = pemToDer(this.options[option]!, isPrivate ? 'PRIVATE KEY' : 'PUBLIC KEY');
      key = await this.runtime.subtle.importKey(
        isPrivate ? 'pkcs8' : 'spki',
        toBuffer(der),
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        [isPrivate ? 'sign' : 'verify'],
      );
    } catch (error) {
      const detail = error instanceof Error && error.message.startsWith('PEM') ? error.message : '';
      throw new AuthPluginConfigurationError(
        `auth-plugin: jwt.${option} is not a readable RSA key${detail === '' ? '' : `: ${detail}`}`,
      );
    }
    const bits = rsaKeyBits(key);
    if (bits < MIN_RSA_BITS) {
      throw new AuthPluginConfigurationError(
        `auth-plugin: jwt.${option} has ${bits} bits; RS256 needs an RSA key of at least ` +
          `${MIN_RSA_BITS} bits`,
      );
    }
    return key;
  }

  /**
   * Reads both RS256 keys and proves that they belong together, so a wrong key
   * stops the start instead of the first sign-in. Does nothing for HS256.
   *
   * @throws {AuthPluginConfigurationError} When a key is unreadable or too small, or the
   *   two are not a pair
   */
  async checkKeys(): Promise<void> {
    if (this.options.algorithm !== 'RS256') return;
    const [signKey, verifyKey] = await Promise.all([this.getSignKey(), this.getVerifyKey()]);
    const probe = new TextEncoder().encode('auth-plugin key check');
    const algorithm = 'RSASSA-PKCS1-v1_5';
    const signature = await this.runtime.subtle.sign(algorithm, signKey, probe);
    if (!(await this.runtime.subtle.verify(algorithm, verifyKey, signature, probe))) {
      throw new AuthPluginConfigurationError(
        'auth-plugin: jwt.publicKey does not belong to jwt.privateKey; configure a matching pair',
      );
    }
  }

  /**
   * Imports each HS256 key once and keeps the imported keys. Index 0 signs;
   * verification tries every entry.
   */
  private async getHmacKeys(): Promise<readonly CryptoKey[]> {
    if (this.cachedHmacKeys) return this.cachedHmacKeys;
    const keys = await Promise.all(
      this.secrets.map((secret) => {
        const keyBytes = typeof secret === 'string' ? new TextEncoder().encode(secret) : secret;
        return this.runtime.subtle.importKey(
          'raw',
          toBuffer(keyBytes),
          { name: 'HMAC', hash: 'SHA-256' },
          false,
          ['sign', 'verify'],
        );
      }),
    );
    this.cachedHmacKeys = keys;
    return keys;
  }

  /**
   * Get or cache the signing key (HS256: the first key; RS256: private key).
   */
  private async getSignKey(): Promise<CryptoKey> {
    if (this.cachedSignKey) {
      return this.cachedSignKey;
    }

    if (this.options.algorithm === 'HS256') {
      return (await this.getHmacKeys())[0]!;
    }
    this.cachedSignKey = await this.importRsaKey('privateKey');
    return this.cachedSignKey;
  }

  /**
   * Get or cache the verification key (RS256: public key).
   */
  private async getVerifyKey(): Promise<CryptoKey> {
    if (this.cachedVerifyKey) {
      return this.cachedVerifyKey;
    }

    this.cachedVerifyKey = await this.importRsaKey('publicKey');

    return this.cachedVerifyKey;
  }

  /**
   * Signs a payload. Without `expiresIn` and without an `exp` of its own, the
   * token ends after {@linkcode DEFAULT_TOKEN_LIFETIME}.
   *
   * @throws {TypeError} When an option is present but cannot be used, a time claim in the
   *   payload is not a finite number, or `sub`, `iss`, `jti` or `aud` is not a non-empty text
   */
  async sign(
    payload: Readonly<Record<string, unknown>>,
    options?: JwtSignOptions,
  ): Promise<string> {
    checkClaims(payload);
    const lifetime = lifetimeSeconds(payload, options);
    const audience = namedParty(options, 'audience', this.options.expectedAudience);
    const issuer = namedParty(options, 'issuer', this.options.expectedIssuer);
    const header = { alg: this.options.algorithm, typ: 'JWT' };

    const iat = Math.floor(this.runtime.now() / 1000);
    const claims: Record<string, unknown> = { ...payload, iat };

    if (lifetime !== undefined) claims.exp = iat + lifetime;
    if (audience !== undefined) claims.aud = audience;
    if (issuer !== undefined) claims.iss = issuer;

    const headerB64 = encodeBase64Url(new TextEncoder().encode(JSON.stringify(header)));
    const payloadB64 = encodeBase64Url(new TextEncoder().encode(JSON.stringify(claims)));

    const message = `${headerB64}.${payloadB64}`;
    const messageBytes = toBuffer(new TextEncoder().encode(message));

    const key = await this.getSignKey();
    const signature = await this.runtime.subtle.sign(
      this.options.algorithm === 'HS256' ? { name: 'HMAC' } : { name: 'RSASSA-PKCS1-v1_5' },
      key,
      messageBytes,
    );
    const signatureB64 = encodeBase64Url(new Uint8Array(signature));

    return `${message}.${signatureB64}`;
  }

  /**
   * Verifies the signature and claims without clock tolerance. Time is read in
   * fractional seconds: rejects at or after `exp`, and strictly before `nbf`.
   *
   * Also refused: a header with `crit` (RFC 7515 §4.1.11: an extension this
   * service does not know), a payload that is not an object, and an `exp`, `nbf`
   * or `iat` that is present but not a finite number. A token without `exp` is
   * accepted, because another service may issue one on purpose.
   */
  async verify<T = Readonly<Record<string, unknown>>>(token: string): Promise<T> {
    const parts = typeof token === 'string' ? token.split('.') : [];
    if (parts.length !== 3) {
      throw new Error('Invalid token format: expected 3 parts');
    }

    const [headerB64, payloadB64, signatureB64] = parts;

    // Reject a header whose `alg` is not the algorithm this service is
    // configured for. Verification already uses the CONFIGURED algorithm (never
    // the header's — that is what defeats the classic RS256→HS256 confusion
    // attack), so this is defense in depth: it turns a mismatched token into a
    // clear error instead of an opaque signature failure, and refuses `alg:
    // none` explicitly.
    let header: unknown;
    try {
      header = JSON.parse(new TextDecoder().decode(decodeBase64Url(headerB64)));
    } catch {
      throw new Error('Invalid token header');
    }
    if (!isRecord(header)) throw new Error('Invalid token header');
    const headerAlg = header.alg;
    if (headerAlg !== this.options.algorithm) {
      throw new Error(
        `Unexpected token algorithm: expected ${this.options.algorithm}, got ${String(headerAlg)}`,
      );
    }

    if (Object.hasOwn(header, 'crit')) {
      throw new Error('Unsupported critical token header');
    }

    // Verify signature
    const message = `${headerB64}.${payloadB64}`;
    const messageBytes = toBuffer(new TextEncoder().encode(message));
    const signatureBytes = toBuffer(decodeBase64Url(signatureB64));

    // Every HS256 key is tried before the refusal, which names none of them;
    // the claim checks below run once, after a signature has matched.
    let isValid = false;
    if (this.options.algorithm === 'HS256') {
      for (const key of await this.getHmacKeys()) {
        if (await this.runtime.subtle.verify({ name: 'HMAC' }, key, signatureBytes, messageBytes)) {
          isValid = true;
          break;
        }
      }
    } else {
      isValid = await this.runtime.subtle.verify(
        { name: 'RSASSA-PKCS1-v1_5' },
        await this.getVerifyKey(),
        signatureBytes,
        messageBytes,
      );
    }

    if (!isValid) {
      throw new Error('Invalid token signature');
    }

    // Parse payload
    let payload: unknown;
    try {
      const payloadBytes = decodeBase64Url(payloadB64);
      payload = JSON.parse(new TextDecoder().decode(payloadBytes));
    } catch {
      throw new Error('Invalid token payload');
    }

    // Validate time-based claims
    const now = this.runtime.now() / 1000;
    if (!isRecord(payload)) throw new Error('Invalid token payload');
    // JSON holds no `undefined`, so an own time claim is one the issuer wrote.
    for (const claim of TIME_CLAIMS) {
      if (Object.hasOwn(payload, claim) && !isTime(payload[claim])) {
        throw new Error(`Invalid token ${claim}`);
      }
    }
    const { exp, nbf } = payload as { readonly exp?: number; readonly nbf?: number };

    if (exp !== undefined && exp <= now) {
      throw new Error('Token expired');
    }
    if (nbf !== undefined && now < nbf) {
      throw new Error('Token not yet valid');
    }

    // Validate audience. RFC 7519 §4.1.3 allows `aud` to be a single string OR
    // an array of strings — a strict `!==` rejected every multi-audience token,
    // which is what Auth0/Cognito/Entra issue.
    if (this.options.expectedAudience !== undefined) {
      const expected = this.options.expectedAudience;
      const aud = payload.aud;
      const matches = Array.isArray(aud) ? aud.includes(expected) : aud === expected;
      if (!matches) {
        throw new Error('Invalid token audience');
      }
    }

    // Validate issuer
    if (this.options.expectedIssuer !== undefined && payload.iss !== this.options.expectedIssuer) {
      throw new Error('Invalid token issuer');
    }

    return payload as T;
  }

  decode<T = Readonly<Record<string, unknown>>>(token: string): T | null {
    const parts = typeof token === 'string' ? token.split('.') : [];
    if (parts.length !== 3) {
      return null;
    }

    const [, payloadB64] = parts;
    try {
      const payloadBytes = decodeBase64Url(payloadB64);
      return JSON.parse(new TextDecoder().decode(payloadBytes)) as T;
    } catch {
      return null;
    }
  }
}
