/**
 * OAuth2 access tokens for FCM HTTP v1, minted from a service account.
 *
 * FCM v1 authenticates with a short-lived bearer token rather than a static
 * key. The token is obtained by signing a JWT assertion with the service
 * account's private key (RS256) and exchanging it at Google's token endpoint.
 * Signing uses `runtime.subtle`, so this carries no npm dependency and runs on
 * every runtime including Cloudflare Workers.
 *
 * @module
 */

import { resolveProbeTiming } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';
import type { FcmTokenSource, INotificationHttp } from '../interfaces/index.ts';
import type { NotificationDeadline } from '../http/bounded-http.ts';
import { boundedExchange } from '../http/bounded-http.ts';
import { pemToDer } from './pem.ts';

/** Google's OAuth2 token endpoint, and the JWT assertion's `aud`. */
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';

/** OAuth2 scope required to send FCM messages. */
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

/** Assertion grant type for a service-account JWT exchange. */
const JWT_BEARER_GRANT = 'urn:ietf:params:oauth:grant-type:jwt-bearer';

/** Lifetime requested for the JWT assertion. Google caps this at one hour. */
const ASSERTION_TTL_SECONDS = 3600;

/**
 * Refresh this long before a token's nominal expiry, so a token is never
 * presented to FCM in the window where clock skew or flight time could have
 * pushed it past the deadline.
 */
const REFRESH_MARGIN_MS = 60_000;

/** Construction inputs for {@linkcode ServiceAccountTokenSource}. */
export interface ServiceAccountTokenSourceOptions {
  /** Service-account email; becomes the assertion's `iss`. */
  readonly clientEmail: string;
  /** PEM PKCS#8 private key used to sign the assertion. */
  readonly privateKey: string;
  /** Runtime services supplying Web Crypto and the wall clock. */
  readonly runtime: IRuntimeServices;
  /** HTTP seam used for the token exchange. */
  readonly http: INotificationHttp;
  /** Bound on one token exchange. */
  readonly deadline: NotificationDeadline;
}

/** Base64url-encodes bytes or a string, unpadded, per JWS. */
function base64url(input: string | Uint8Array): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Shape of a successful OAuth2 token response. */
interface TokenResponse {
  readonly access_token: string;
  readonly expires_in: number;
}

function isTokenResponse(value: unknown): value is TokenResponse {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as { access_token?: unknown; expires_in?: unknown };
  return typeof candidate.access_token === 'string' && typeof candidate.expires_in === 'number';
}

/**
 * Mints FCM access tokens by signing a service-account JWT assertion and
 * exchanging it for an OAuth2 token, caching the result until shortly before it
 * expires.
 *
 * The signing key is imported once and reused; tokens are valid for about an
 * hour, so re-signing per notification would add an RSA signature and a network
 * round trip to every send.
 *
 * @since 0.1.0
 */
export class ServiceAccountTokenSource implements FcmTokenSource {
  readonly #clientEmail: string;
  readonly #privateKey: string;
  readonly #runtime: IRuntimeServices;
  readonly #http: INotificationHttp;
  readonly #deadline: NotificationDeadline;
  readonly #requestBound: boolean;
  #signKey: CryptoKey | null = null;
  #cachedToken: string | null = null;
  #expiresAtMs = 0;
  #inFlight: Promise<string> | null = null;

  /**
   * @param options - Service-account credentials and the runtime/HTTP seams
   */
  constructor(options: ServiceAccountTokenSourceOptions) {
    this.#clientEmail = options.clientEmail;
    this.#privateKey = options.privateKey;
    this.#runtime = options.runtime;
    this.#http = options.http;
    this.#deadline = options.deadline;
    this.#requestBound = resolveProbeTiming(options.runtime).requestBound === true;
  }

  /**
   * Returns a cached token when one is still comfortably valid, otherwise
   * signs a fresh assertion and exchanges it.
   *
   * @returns The bearer token to present to FCM
   * @throws {Error} If the private key cannot be imported, or the token
   * exchange returns a non-OK response or an unrecognized body
   * @since 0.1.0
   */
  getAccessToken(): Promise<string> {
    if (this.#cachedToken !== null && this.#runtime.now() < this.#expiresAtMs) {
      return Promise.resolve(this.#cachedToken);
    }
    // On Workers a refresh ends with the request that started it, so another
    // request must not wait for it.
    if (this.#requestBound) {
      return this.#refresh();
    }
    // Concurrent senders share one refresh. Without this, a burst of N
    // notifications on a cold cache costs N RSA signatures and N token
    // exchanges — all but one of them wasted.
    if (this.#inFlight === null) {
      this.#inFlight = this.#refresh().finally(() => {
        this.#inFlight = null;
      });
    }
    return this.#inFlight;
  }

  /** Signs a fresh assertion and exchanges it for an access token. */
  async #refresh(): Promise<string> {
    // The bound also ends a shared attempt, so one exchange that never answers
    // does not hold every later sender.
    const response = await boundedExchange(
      this.#deadline,
      'notification-plugin (fcm): token exchange',
      this.#http,
      async (post) => {
        const assertion = await this.#createAssertion();
        const body = `grant_type=${encodeURIComponent(JWT_BEARER_GRANT)}&assertion=${encodeURIComponent(
          assertion,
        )}`;
        return post(TOKEN_ENDPOINT, body, { 'Content-Type': 'application/x-www-form-urlencoded' });
      },
    );
    if (!response.ok) {
      throw new Error(`FCM token exchange failed (${response.status}): ${response.text}`);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(response.text);
    } catch {
      throw new Error('FCM token exchange returned a non-JSON body');
    }
    if (!isTokenResponse(parsed)) {
      throw new Error('FCM token exchange returned no access_token');
    }

    const lifetimeMs = parsed.expires_in * 1000;
    // Never let the margin consume the whole lifetime: a token valid for less
    // than the margin would be cached already-expired, so every send would
    // re-exchange. Cap the margin at half the lifetime instead.
    const marginMs = Math.min(REFRESH_MARGIN_MS, lifetimeMs / 2);
    this.#cachedToken = parsed.access_token;
    this.#expiresAtMs = this.#runtime.now() + lifetimeMs - marginMs;
    return parsed.access_token;
  }

  /** Builds and signs the RS256 JWT assertion. */
  async #createAssertion(): Promise<string> {
    const key = await this.#getSignKey();
    const issuedAt = Math.floor(this.#runtime.now() / 1000);

    const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = base64url(
      JSON.stringify({
        iss: this.#clientEmail,
        scope: FCM_SCOPE,
        aud: TOKEN_ENDPOINT,
        iat: issuedAt,
        exp: issuedAt + ASSERTION_TTL_SECONDS,
      }),
    );
    const signingInput = `${header}.${claims}`;

    const signature = await this.#runtime.subtle.sign(
      { name: 'RSASSA-PKCS1-v1_5' },
      key,
      new TextEncoder().encode(signingInput),
    );

    return `${signingInput}.${base64url(new Uint8Array(signature))}`;
  }

  /**
   * Reads the signing key without sending anything, so a wrong key can stop the
   * start instead of the first notification.
   *
   * @throws {Error} When the key cannot be read, or is an RSA key under 2048 bits
   * @since 0.15.0
   */
  async checkKey(): Promise<void> {
    await this.#getSignKey();
  }

  /** Imports the PKCS#8 signing key once and caches it. */
  async #getSignKey(): Promise<CryptoKey> {
    if (this.#signKey === null) {
      let der: Uint8Array;
      try {
        der = pemToDer(this.#privateKey, 'PRIVATE KEY');
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'the text is not a PEM key';
        throw new Error(`FCM "privateKey" cannot be read: ${reason}`, { cause: error });
      }
      let key: CryptoKey;
      try {
        key = await this.#runtime.subtle.importKey(
          'pkcs8',
          der as unknown as BufferSource,
          { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
          false,
          ['sign'],
        );
      } catch {
        throw new Error('FCM "privateKey" is not a readable PKCS#8 RSA key');
      }
      const bits = (key.algorithm as RsaHashedKeyAlgorithm).modulusLength;
      if (bits < 2048) {
        throw new Error(`FCM "privateKey" has ${bits} bits; at least 2048 are needed`);
      }
      this.#signKey = key;
    }
    return this.#signKey;
  }
}
