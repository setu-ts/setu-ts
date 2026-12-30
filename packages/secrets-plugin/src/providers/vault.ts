/**
 * HashiCorpVaultProvider — retrieves and rotates secrets in HashiCorp Vault's
 * KV v2 engine over the web-standard `fetch` (no SDK, Workers-compatible). A
 * secret's string value is stored under the `value` field of the KV item.
 *
 * @module
 */
import { readVaultOptions } from './options.ts';
import { withDeadline } from '@setu-ts/common';
import type { DeadlineOptions } from '@setu-ts/common';
import type { IVaultHttp, SecretProvider } from '../interfaces/index.ts';
import { SecretProviderUnavailableError } from '../errors.ts';
import { printableSecretName } from '../services/secret-name.ts';

/** Provider name carried on {@linkcode SecretProviderUnavailableError}. */
const PROVIDER_NAME = 'HashiCorpVaultProvider';

/** Default bound on one Vault request, in milliseconds. */
const DEFAULT_REQUEST_TIMEOUT_MS = 5000;

/** HTTP status signalling an absent secret. */
const HTTP_NOT_FOUND = 404;

/** Default KV v2 mount path. */
const DEFAULT_MOUNT = 'secret';

/** KV field under which the secret string is stored. */
const VALUE_FIELD = 'value';

/**
 * The largest response body a read accepts, in bytes (M101a security audit
 * O2). A KV v2 read carries one string value plus metadata; a body past this
 * is not a secret this provider wrote, and reading it whole would let a
 * misbehaving server exhaust memory inside `requestTimeoutMs`.
 */
const MAX_RESPONSE_BYTES = 1_048_576;

/** The first allocation for a Vault answer; it doubles up to the cap. */
const INITIAL_BODY_BUFFER_BYTES = 16_384;

/**
 * The longest encoded secret path, in characters (M101a security audit L2).
 * A longer name is refused as an input error before any request, rather than
 * failing inside the transport and reading as an outage.
 */
const MAX_SECRET_PATH_LENGTH = 4096;

/**
 * Options for {@linkcode HashiCorpVaultProvider}.
 *
 * @since 0.1.0
 */
export interface HashiCorpVaultProviderOptions {
  /** Vault server address, e.g. `https://vault.example.com`. */
  address?: string | undefined;
  /** Vault auth token sent as `X-Vault-Token`. */
  token?: string | undefined;
  /** KV v2 mount path. Default `secret`. */
  mount?: string | undefined;
  /** Injected `fetch`-shaped function; defaults to global `fetch`. */
  http?: IVaultHttp | undefined;
  /**
   * Bound on one Vault request, in milliseconds (M101a V8-4). A request that
   * fails on the network or does not answer in time rejects with
   * {@linkcode SecretProviderUnavailableError} (`503`) and its signal is
   * aborted. `0` disables the bound. Must be a finite number in
   * `0`–`2147483647`; anything else throws `RangeError` at construction.
   *
   * @default 5000
   * @since 0.9.0
   */
  requestTimeoutMs?: number | undefined;
  /**
   * Timer surface the bound runs on. `SecretsPlugin` supplies the runtime's
   * timers; a directly constructed provider falls back to the ambient
   * `setTimeout`/`clearTimeout`.
   *
   * @since 0.9.0
   */
  timing?: DeadlineOptions['timing'];
}

/** Shape of a Vault KV v2 read response body. */
interface VaultReadBody {
  data?: { data?: Record<string, unknown> };
}

/** Parses a read response. A parser's own message quotes the text, which may hold the secret. */
function readVaultBody(text: string): VaultReadBody {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (typeof body !== 'object' || body === null) {
    throw new TypeError('Vault read must return a JSON object.');
  }
  return body;
}

/**
 * What one bounded request yields: the status, and the body text when it was
 * asked for. The body is read (or released) INSIDE the bound, so a server that
 * sends headers and then stalls cannot outlive `requestTimeoutMs`.
 */
interface VaultAnswer {
  readonly status: number;
  readonly ok: boolean;
  readonly text: string | null;
  /** The body was larger than {@linkcode MAX_RESPONSE_BYTES} and was not read. */
  readonly oversized: boolean;
}

/**
 * Reads a response body as text, stopping at {@linkcode MAX_RESPONSE_BYTES}.
 *
 * @param res - The response whose body to read
 * @returns The text, or `null` when the body was larger than the cap, in which
 *   case the rest of it is cancelled
 */
async function readCappedText(res: Response): Promise<string | null> {
  if (res.body === null) {
    return '';
  }
  const reader = res.body.getReader();
  // Each chunk is copied into one owned buffer and then released. Keeping the
  // chunks instead would keep their backing buffers alive, and a runtime may
  // hand a tiny chunk over a much larger one (Deno: 16 bytes over 64 KiB), so
  // the memory held would not be bounded by the byte count.
  let buffer = new Uint8Array(INITIAL_BODY_BUFFER_BYTES);
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    const end = total + value.byteLength;
    if (end > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => {
        // Already closed: nothing left to release.
      });
      return null;
    }
    if (end > buffer.byteLength) {
      const grown = new Uint8Array(
        Math.min(MAX_RESPONSE_BYTES, Math.max(buffer.byteLength * 2, end)),
      );
      grown.set(buffer.subarray(0, total));
      buffer = grown;
    }
    buffer.set(value, total);
    total = end;
  }
  return new TextDecoder().decode(buffer.subarray(0, total));
}

/**
 * Turns a secret name into the URL path below the KV v2 `data/` segment
 * (M101a security audit O1).
 *
 * Each `/`-separated segment is percent-encoded, so a name cannot add a query,
 * a fragment or a `%2e%2e` that the server decodes. An empty, `.` or `..`
 * segment is refused: it would let a name address a Vault endpoint outside
 * the mount, with the token attached.
 *
 * @param name - The secret path relative to the mount
 * @returns The encoded path
 * @throws {Error} When a segment is empty, `.` or `..`, or the encoded path is
 *   longer than {@linkcode MAX_SECRET_PATH_LENGTH} characters
 */
function secretPath(name: string): string {
  // Encoding never shortens a name, so a name already over the cap is
  // refused first, before anything quotes it or splits it.
  if (name.length > MAX_SECRET_PATH_LENGTH) {
    throw new Error(
      `Vault secret name is longer than ${MAX_SECRET_PATH_LENGTH} characters once encoded`,
    );
  }
  const segments = name.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new Error(
        `Vault secret name ${printableSecretName(name)} has an empty, "." or ".." path segment`,
      );
    }
  }
  const path = segments.map(encodeURIComponent).join('/');
  if (path.length > MAX_SECRET_PATH_LENGTH) {
    throw new Error(
      `Vault secret name is longer than ${MAX_SECRET_PATH_LENGTH} characters once encoded`,
    );
  }
  return path;
}

/** URL schemes a Vault address may use. */
const ADDRESS_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:']);

/**
 * Whether `address` parses as an absolute `http:`/`https:` URL.
 *
 * @param address - The configured address, trailing slashes trimmed
 */
function isValidAddress(address: string): boolean {
  try {
    return ADDRESS_PROTOCOLS.has(new URL(address).protocol);
  } catch {
    return false;
  }
}

/** Redirect statuses a Vault answer may carry. */
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** Why a redirect was not followed; never quotes the `Location` value. */
function redirectError(): Error {
  return new Error(
    'Vault answered with a redirect to another address; set address to the cluster address or the active node.',
  );
}

/**
 * Resolves `location` against the request URL, returning the target only
 * when it shares the request's origin (scheme, host and port).
 */
function resolveSameOriginRedirect(currentUrl: string, location: string | null): string | null {
  if (location === null || location.trim() === '') return null;
  try {
    const resolved = new URL(location, currentUrl);
    return resolved.origin === new URL(currentUrl).origin ? resolved.href : null;
  } catch {
    return null;
  }
}

/** Releases a response body without letting a failed cancel fail the call. */
async function releaseBody(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => {
    // A body the transport already closed cannot be cancelled; the
    // status still answered.
  });
}

/**
 * Whether any text of a failure contains `token`: its own properties (message,
 * stack, cause and the errors of an aggregate included), at any depth. A
 * failure that cannot be read counts as containing it.
 */
function failureContainsToken(value: unknown, token: string, seen: Set<object>): boolean {
  if (typeof value === 'string') return value.includes(token);
  if (value === null || typeof value !== 'object' || seen.has(value)) return false;
  seen.add(value);
  try {
    const { message } = value as { readonly message?: unknown };
    return (
      failureContainsToken(message, token, seen) ||
      Reflect.ownKeys(value).some((key) =>
        failureContainsToken((value as Record<PropertyKey, unknown>)[key], token, seen),
      )
    );
  } catch {
    return true;
  }
}

/**
 * HashiCorp Vault (KV v2) provider.
 *
 * @since 0.1.0
 */
export class HashiCorpVaultProvider implements SecretProvider {
  readonly #address: string;
  readonly #token: string;
  readonly #mount: string;
  readonly #http: IVaultHttp;
  readonly #timeoutMs: number;
  readonly #timing: DeadlineOptions['timing'];
  #ready = false;

  /**
   * @param options - Vault connection/injection options
   * @throws {RangeError} When `requestTimeoutMs` is out of range
   */
  constructor(options?: HashiCorpVaultProviderOptions) {
    const checked = readVaultOptions(options);
    this.#address = (checked.address ?? '').replace(/\/+$/, '');
    this.#token = checked.token ?? '';
    this.#mount = checked.mount ?? DEFAULT_MOUNT;
    this.#http = checked.http ?? ((url, init): Promise<Response> => fetch(url, init));
    this.#timeoutMs = checked.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#timing = checked.timing;
  }

  connect(): Promise<void> {
    if (this.#address === '') {
      return Promise.reject(new Error('HashiCorpVaultProvider requires options.address'));
    }
    if (!isValidAddress(this.#address)) {
      // The value is not echoed: an address can carry credentials in its
      // userinfo, and the message reaches logs.
      return Promise.reject(
        new Error('HashiCorpVaultProvider requires options.address to be an http(s) URL'),
      );
    }
    if (this.#token === '') {
      return Promise.reject(new Error('HashiCorpVaultProvider requires options.token'));
    }
    this.#ready = true;
    return Promise.resolve();
  }

  disconnect(): Promise<void> {
    this.#ready = false;
    return Promise.resolve();
  }

  isReady(): boolean {
    return this.#ready;
  }

  /**
   * Reads a secret from Vault's KV v2 engine.
   *
   * @param name - The secret path (relative to the mount)
   * @returns The value, or `null` when absent
   * @throws {SecretProviderUnavailableError} When Vault cannot be reached or
   *   answers HTTP 5xx or does not answer within `requestTimeoutMs`
   * @throws {Error} On a non-404 4xx response or a body that is not JSON
   */
  async get(name: string): Promise<string | null> {
    const res = await this.#request(
      this.#dataUrl(name),
      {
        method: 'GET',
        headers: { 'X-Vault-Token': this.#token },
      },
      true,
      false,
    );
    if (res.status === HTTP_NOT_FOUND) {
      return null;
    }
    if (res.status >= 500) {
      throw new SecretProviderUnavailableError(
        PROVIDER_NAME,
        new Error(`Vault read failed: HTTP ${res.status}`),
      );
    }
    if (res.oversized) {
      throw new Error(
        `Vault read for ${printableSecretName(name)} exceeded ${MAX_RESPONSE_BYTES} bytes`,
      );
    }
    if (!res.ok) {
      throw new Error(`Vault read failed for ${printableSecretName(name)}: HTTP ${res.status}`);
    }
    // Parsed outside the bound: a Vault that answered with a malformed body
    // is a plain error, not an unreachable provider.
    const body = readVaultBody(res.text ?? '');
    const value = body.data?.data?.[VALUE_FIELD];
    if (typeof value !== 'string') throw new TypeError('Vault read must return a string value.');
    return value;
  }

  /**
   * Writes a new secret version to Vault's KV v2 engine.
   *
   * @param name - The secret path (relative to the mount)
   * @param value - The new value
   * @throws {SecretProviderUnavailableError} When Vault cannot be reached or
   *   answers HTTP 5xx or does not answer within `requestTimeoutMs`
   * @throws {Error} On an HTTP 4xx response
   */
  async set(name: string, value: string): Promise<void> {
    const res = await this.#request(
      this.#dataUrl(name),
      {
        method: 'POST',
        headers: {
          'X-Vault-Token': this.#token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ data: { [VALUE_FIELD]: value } }),
      },
      false,
      false,
    );
    if (res.status >= 500) {
      throw new SecretProviderUnavailableError(
        PROVIDER_NAME,
        new Error(`Vault write failed: HTTP ${res.status}`),
      );
    }
    if (!res.ok) {
      throw new Error(`Vault write failed for ${printableSecretName(name)}: HTTP ${res.status}`);
    }
  }

  /**
   * Probes Vault's unauthenticated `/v1/sys/health` (M90b). Any HTTP
   * response proves the server answered — Vault reports its standby and
   * sealing states through STATUS CODES on this endpoint, all of which mean
   * "reachable" — and a network failure does not. No secret is read and the
   * auth token is not sent: the health endpoint is unauthenticated by
   * design, and a read is not a probe.
   *
   * @returns `true` when the Vault server answers
   * @since 0.5.0
   */
  async isHealthy(): Promise<boolean> {
    if (this.#address === '') {
      return false;
    }
    try {
      await this.#request(`${this.#address}/v1/sys/health`, { method: 'GET' }, false, true);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Sends one request under the `requestTimeoutMs` bound (M101a V8-4).
   *
   * A transport failure and an expired bound both become
   * {@linkcode SecretProviderUnavailableError}: either way Vault did not
   * answer, and the caller needs a retryable `503`, not a masked `500`. Any
   * status is returned unchanged. The body is consumed inside the same bound:
   * read as text when `readBody` is set and the status carries one worth
   * reading, otherwise cancelled so the connection is not held open — so a
   * server that sends headers and then stalls is unreachable too. Redirects
   * are manual: one same-origin redirect is followed inside the same bound,
   * any other redirect is an outage, and a probe treats any redirect as an
   * answer without following it.
   */
  async #request(
    url: string,
    init: RequestInit,
    readBody: boolean,
    isProbe: boolean,
  ): Promise<VaultAnswer> {
    try {
      return await withDeadline(
        async (signal) => {
          let currentUrl = url;
          let followed = false;
          // One redirect at most, inside this same bound: the loop only
          // continues after a same-origin redirect, and every other
          // redirect returns or throws.
          for (;;) {
            const res = await this.#http(currentUrl, {
              ...init,
              signal,
              redirect: 'manual',
            });
            if (res.status === 0 || REDIRECT_STATUSES.has(res.status)) {
              if (isProbe) {
                await releaseBody(res);
                return { status: res.status, ok: res.ok, text: null, oversized: false };
              }
              const location =
                typeof res.headers?.get === 'function' ? res.headers.get('location') : null;
              const nextUrl =
                res.status === 0 || followed
                  ? null
                  : resolveSameOriginRedirect(currentUrl, location);
              if (nextUrl === null) {
                await releaseBody(res);
                throw redirectError();
              }
              await releaseBody(res);
              currentUrl = nextUrl;
              followed = true;
              continue;
            }
            if (readBody && res.ok) {
              const text = await readCappedText(res);
              return { status: res.status, ok: true, text, oversized: text === null };
            }
            await releaseBody(res);
            return { status: res.status, ok: res.ok, text: null, oversized: false };
          }
        },
        {
          timeoutMs: this.#timeoutMs,
          onTimeout: () => new Error(`Vault did not answer within ${this.#timeoutMs} ms`),
          ...(this.#timing !== undefined && { timing: this.#timing }),
        },
      );
    } catch (error) {
      // The error names the outage only; it never holds the token.
      const cause =
        this.#token !== '' && failureContainsToken(error, this.#token, new Set())
          ? new Error('Vault request failed')
          : error;
      throw new SecretProviderUnavailableError(PROVIDER_NAME, cause);
    }
  }

  /** Builds the KV v2 data URL for a secret path. */
  #dataUrl(name: string): string {
    return `${this.#address}/v1/${this.#mount}/data/${secretPath(name)}`;
  }
}
