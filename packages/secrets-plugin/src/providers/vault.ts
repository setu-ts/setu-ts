/**
 * HashiCorpVaultProvider — retrieves and rotates secrets in HashiCorp Vault's
 * KV v2 engine over the web-standard `fetch` (no SDK, Workers-compatible). A
 * secret's string value is stored under the `value` field of the KV item, or
 * under the field named after `#` in the secret name (`db/main#password`).
 * Writes read the current version first and keep the other fields.
 *
 * @module
 */
import { isVisibleAscii, readVaultOptions } from './options.ts';
import { withDeadline } from '@setu-ts/common';
import type { DeadlineOptions } from '@setu-ts/common';
import type { IVaultHttp, SecretProvider } from '../interfaces/index.ts';
import { SecretProviderUnavailableError } from '../errors.ts';
import { printableSecretName } from '../services/secret-name.ts';

/** Provider name carried on {@linkcode SecretProviderUnavailableError}. */
const PROVIDER_NAME = 'HashiCorpVaultProvider';

/** Default bound on one Vault request, in milliseconds. */
const DEFAULT_REQUEST_TIMEOUT_MS = 5000;

/** HTTP status signalling a refused write. */
const HTTP_BAD_REQUEST = 400;

/** HTTP status signalling an absent secret. */
const HTTP_NOT_FOUND = 404;

/** HTTP status signalling a refused token. */
const HTTP_FORBIDDEN = 403;

/** HTTP status a store answers when one client asks faster than its quota allows. */
const HTTP_TOO_MANY_REQUESTS = 429;

/** Whether a read/write status means the store cannot serve the call now: a 5xx, or a 429. */
function isOutageStatus(status: number): boolean {
  return status >= 500 || status === HTTP_TOO_MANY_REQUESTS;
}

/** How long a refused fresh token blocks asking the token function again. */
const TOKEN_RETRY_WAIT_MS = 10_000;

/** Default KV v2 mount path. */
const DEFAULT_MOUNT = 'secret';

/** KV field under which the secret string is stored without a `#` field. */
const VALUE_FIELD = 'value';

/** The most writes one `set()` makes before giving up on a racing writer. */
const MAX_WRITE_ATTEMPTS = 3;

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
  /**
   * Vault auth token sent as `X-Vault-Token`, or a function that supplies
   * it. A function is called once by `connect()` and again after a `403`
   * so a fresh token can retry the request once; it is not called at
   * construction.
   *
   * @since 0.15.0
   */
  token?: string | (() => string | Promise<string>) | undefined;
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
  /**
   * Monotonic clock, in milliseconds, used to time the wait after a freshly
   * fetched token is refused. `SecretsPlugin` supplies the runtime's
   * `hrtime`; a directly constructed provider falls back to
   * `performance.now()`.
   *
   * @since 0.15.0
   */
  clock?: (() => number) | undefined;
  /**
   * Whether one request's unfinished token fetch must not be shared with
   * another request (Cloudflare Workers). Internal: `SecretsPlugin` sets it
   * from the runtime's `requestBound`. When true, each `403` asks the token
   * function for itself.
   *
   * @since 0.15.0
   */
  requestBound?: boolean | undefined;
}

/** Shape of a Vault KV v2 read response body. */
interface VaultReadBody {
  data?: { data?: Record<string, unknown>; metadata?: { version?: unknown } };
}

/** A secret name split at the last `#`: the path, and the field it names. */
interface ParsedSecretName {
  readonly path: string;
  readonly field: string;
  /** Whether a `#` named the field, rather than the default `value` field. */
  readonly explicit: boolean;
}

/** Splits a name at the last `#`. An empty path or an empty field is refused. */
function parseSecretName(name: string): ParsedSecretName {
  const hash = name.lastIndexOf('#');
  if (hash === -1) return { path: name, field: VALUE_FIELD, explicit: false };
  const path = name.slice(0, hash);
  const field = name.slice(hash + 1);
  if (path === '' || field === '') {
    throw new Error(`Vault secret name ${printableSecretName(name)} has an empty path or field`);
  }
  return { path, field, explicit: true };
}

/** What a write builds on: the fields to keep, and the version they belong to. */
interface CurrentVersion {
  readonly fields: Readonly<Record<string, unknown>>;
  readonly cas: number;
}

/** The field map of a read body, or `undefined` when it is not an object. */
function dataFields(body: VaultReadBody): Record<string, unknown> | undefined {
  const fields = body.data?.data;
  return typeof fields === 'object' && fields !== null && !Array.isArray(fields)
    ? fields
    : undefined;
}

/**
 * The version a `404` body carries for a deleted latest version, or `0` when
 * the body is absent, not JSON, or carries no version. A `404` is still an
 * absent secret, so a bad body must not stop a create.
 */
function versionFromNotFoundBody(text: string | null): number {
  if (text === null) return 0;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return 0;
  }
  if (typeof body !== 'object' || body === null) return 0;
  const version = (body as VaultReadBody).data?.metadata?.version;
  return typeof version === 'number' && Number.isInteger(version) && version >= 0 ? version : 0;
}

/**
 * Reports whether a parsed number is written back with the digits it was read
 * with. Where the runtime doesn't give the number's text, only its size is
 * checked.
 */
function keepsNumber(value: number, source: string | undefined): boolean {
  if (source === undefined) return Math.abs(value) <= Number.MAX_SAFE_INTEGER;
  return (
    Number.isFinite(value) &&
    source.length <= MAX_NUMBER_LENGTH &&
    significantDigits(source) === significantDigits(String(value))
  );
}

/** The digits of a number's text without sign, point, exponent and outer zeros. */
function significantDigits(text: string): string {
  return text
    .replace(/e.*$/i, '')
    .replace(/[-.]/g, '')
    .replace(/^0+|0+$/g, '');
}

/** The longest number text compared digit by digit; a longer one is refused. */
const MAX_NUMBER_LENGTH = 400;

/**
 * The fields and version of a read that a write builds on. Refused when they
 * cannot be written back as they were: the write would change other fields.
 */
function currentVersion(text: string, name: string): CurrentVersion {
  let exact = true;
  const body = readVaultBody(text, (_key, value: unknown, context?: { source?: string }) => {
    if (typeof value === 'number' && !keepsNumber(value, context?.source)) exact = false;
    return value;
  });
  if (!exact) {
    throw new Error(
      `Vault secret ${printableSecretName(name)} was not written: a field holds a number that can't be kept exactly; store it as text`,
    );
  }
  const fields = body.data?.data === null ? {} : dataFields(body);
  const version = body.data?.metadata?.version;
  if (fields === undefined || typeof version !== 'number' || !Number.isInteger(version)) {
    throw new Error(
      `Vault secret ${printableSecretName(name)} was not written: the read before it gave no fields or no version`,
    );
  }
  return { fields, cas: version };
}

/** Parses a read response. A parser's own message quotes the text, which may hold the secret. */
function readVaultBody(
  text: string,
  reviver?: (key: string, value: unknown, context?: { source?: string }) => unknown,
): VaultReadBody {
  let body: unknown;
  try {
    body = JSON.parse(text, reviver);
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

/** Which answers a request reads the body of, inside the bound. */
type BodyReadMode = 'none' | 'ok' | 'ok-or-not-found' | 'bad-request-only';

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

/** The class name of a thrown value, and nothing else: its message may hold a secret. */
function errorClassName(error: unknown): string {
  if (error instanceof Error) {
    const name: unknown = error.constructor?.name;
    if (typeof name === 'string' && name !== '') return name;
  }
  return 'Error';
}

/**
 * Checks a token function's answer like a string token, empty included.
 * The answer is never quoted.
 */
function checkTokenAnswer(answer: unknown): string {
  if (typeof answer !== 'string') {
    throw new Error('Vault token function failed: it returned a non-string value.');
  }
  if (answer === '') {
    throw new Error('Vault token function failed: it returned an empty token.');
  }
  if (!isVisibleAscii(answer)) {
    throw new Error(
      'Vault token function failed: it returned a token that is not visible ASCII characters without spaces.',
    );
  }
  return answer;
}

/**
 * HashiCorp Vault (KV v2) provider.
 *
 * @since 0.1.0
 */
export class HashiCorpVaultProvider implements SecretProvider {
  readonly #address: string;
  readonly #tokenSource: string | (() => string | Promise<string>) | undefined;
  #currentToken = '';
  readonly #mount: string;
  readonly #http: IVaultHttp;
  readonly #timeoutMs: number;
  readonly #timing: DeadlineOptions['timing'];
  readonly #clock: () => number;
  readonly #requestBound: boolean;
  #ready = false;
  /** Bumped by `disconnect()`, so a token fetch settling after it stores nothing. */
  #generation = 0;
  /** The one token fetch in flight, shared unless `requestBound`. */
  #tokenFetch: Promise<string> | null = null;
  /** When a freshly fetched token was refused, on the monotonic clock. */
  #refusedAt: number | undefined;

  /**
   * @param options - Vault connection/injection options
   * @throws {RangeError} When `requestTimeoutMs` is out of range
   */
  constructor(options?: HashiCorpVaultProviderOptions) {
    const checked = readVaultOptions(options);
    this.#address = (checked.address ?? '').replace(/\/+$/, '');
    this.#tokenSource = checked.token;
    this.#currentToken = typeof checked.token === 'string' ? checked.token : '';
    this.#mount = checked.mount ?? DEFAULT_MOUNT;
    this.#http = checked.http ?? ((url, init): Promise<Response> => fetch(url, init));
    this.#timeoutMs = checked.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#timing = checked.timing;
    this.#clock = checked.clock ?? (() => performance.now());
    this.#requestBound = checked.requestBound ?? false;
  }

  async connect(): Promise<void> {
    if (this.#address === '') {
      throw new Error('HashiCorpVaultProvider requires options.address');
    }
    if (!isValidAddress(this.#address)) {
      // The value is not echoed: an address can carry credentials in its
      // userinfo, and the message reaches logs.
      throw new Error('HashiCorpVaultProvider requires options.address to be an http(s) URL');
    }
    if (typeof this.#tokenSource === 'function') {
      const generation = this.#generation;
      await this.#startTokenFetch();
      // A disconnect while the function ran wins: the late answer is stored
      // nowhere, and readiness stays cleared.
      if (generation === this.#generation) this.#ready = true;
      return;
    }
    if (this.#currentToken === '') {
      throw new Error('HashiCorpVaultProvider requires options.token');
    }
    this.#ready = true;
  }

  disconnect(): Promise<void> {
    this.#generation++;
    this.#ready = false;
    this.#tokenFetch = null;
    this.#refusedAt = undefined;
    return Promise.resolve();
  }

  isReady(): boolean {
    return this.#ready;
  }

  /**
   * Reads a secret from Vault's KV v2 engine, or one field of it when the
   * name carries a `#field` suffix.
   *
   * @param name - The secret path (relative to the mount), optionally with
   *   `#field` naming one field of the secret
   * @returns The value, or `null` when absent, or when a named field is
   *   absent from an existing secret
   * @throws {SecretProviderUnavailableError} When Vault cannot be reached or
   *   answers HTTP 5xx or 429 or does not answer within `requestTimeoutMs`
   * @throws {Error} On a non-404 4xx response, a body that is not JSON, a
   *   field that is not text, or a secret that has no `value` field
   */
  async get(name: string): Promise<string | null> {
    const parsed = parseSecretName(name);
    const res = await this.#authedRequest(
      parsed.path,
      (token) => ({ method: 'GET', headers: { 'X-Vault-Token': token } }),
      'ok',
    );
    if (res.status === HTTP_NOT_FOUND) {
      return null;
    }
    if (isOutageStatus(res.status)) {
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
    const fields = dataFields(readVaultBody(res.text ?? ''));
    if (fields !== undefined && Object.hasOwn(fields, parsed.field)) {
      const value = fields[parsed.field];
      if (typeof value !== 'string') {
        throw new Error(
          `Vault read for ${printableSecretName(name)}: field ${printableSecretName(parsed.field)} must be text`,
        );
      }
      return value;
    }
    if (parsed.explicit) return null;
    throw new Error(
      `Vault read for ${printableSecretName(name)}: item has no field ${VALUE_FIELD}; name the one to read with '#<field>'`,
    );
  }

  /**
   * Writes a new secret version to Vault's KV v2 engine, keeping every other
   * field and guarding the write with the version just read.
   *
   * @param name - The secret path (relative to the mount), optionally with
   *   `#field` naming one field of the secret
   * @param value - The new value
   * @throws {SecretProviderUnavailableError} When Vault cannot be reached or
   *   answers HTTP 5xx or 429 or does not answer within `requestTimeoutMs`
   * @throws {Error} On an HTTP 4xx response, or when the secret changed
   *   under the write on every attempt
   */
  async set(name: string, value: string): Promise<void> {
    const parsed = parseSecretName(name);
    for (let attempt = 1; attempt <= MAX_WRITE_ATTEMPTS; attempt++) {
      const current = await this.#readCurrentSecret(parsed.path, name, parsed.field);
      // fromEntries makes an own `__proto__` field, unlike assignment.
      const data = Object.fromEntries([...Object.entries(current.fields), [parsed.field, value]]);
      const res = await this.#authedRequest(
        parsed.path,
        (token) => ({
          method: 'POST',
          headers: {
            'X-Vault-Token': token,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ options: { cas: current.cas }, data }),
        }),
        'bad-request-only',
      );
      if (isOutageStatus(res.status)) {
        throw new SecretProviderUnavailableError(
          PROVIDER_NAME,
          new Error(`Vault write failed: HTTP ${res.status}`),
        );
      }
      if (!res.ok) {
        if (res.status === HTTP_BAD_REQUEST && res.text?.includes('check-and-set') === true) {
          if (attempt === MAX_WRITE_ATTEMPTS) {
            throw new Error(
              `Vault secret ${printableSecretName(name)} (field ${printableSecretName(parsed.field)}) changed while it was being written`,
            );
          }
          continue;
        }
        throw new Error(`Vault write failed for ${printableSecretName(name)}: HTTP ${res.status}`);
      }
      return;
    }
  }

  /** Reads the fields and version a `set()` writes against. */
  async #readCurrentSecret(path: string, name: string, field: string): Promise<CurrentVersion> {
    const res = await this.#authedRequest(
      path,
      (token) => ({ method: 'GET', headers: { 'X-Vault-Token': token } }),
      'ok-or-not-found',
    );
    if (res.status === HTTP_FORBIDDEN) {
      throw new Error(
        `Vault read for ${printableSecretName(name)} (field ${printableSecretName(field)}) failed: HTTP 403; the token needs read as well as update/create on that path`,
      );
    }
    if (res.status === HTTP_NOT_FOUND) {
      if (res.oversized) {
        throw new Error(
          `Vault read for ${printableSecretName(name)} exceeded ${MAX_RESPONSE_BYTES} bytes`,
        );
      }
      return { fields: {}, cas: versionFromNotFoundBody(res.text) };
    }
    if (isOutageStatus(res.status)) {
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
    return currentVersion(res.text ?? '', name);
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
      await this.#request(`${this.#address}/v1/sys/health`, { method: 'GET' }, 'none', true);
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
    readBody: BodyReadMode,
    isProbe: boolean,
    token = '',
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
            const shouldRead =
              (readBody === 'ok' && res.ok) ||
              (readBody === 'ok-or-not-found' && (res.ok || res.status === HTTP_NOT_FOUND)) ||
              (readBody === 'bad-request-only' && res.status === HTTP_BAD_REQUEST);
            if (shouldRead) {
              const text = await readCappedText(res);
              return { status: res.status, ok: res.ok, text, oversized: text === null };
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
      // The error names the outage only; it never holds the token used here.
      const cause =
        token !== '' && failureContainsToken(error, token, new Set())
          ? new Error('Vault request failed')
          : error;
      throw new SecretProviderUnavailableError(PROVIDER_NAME, cause);
    }
  }

  /**
   * Sends one authenticated request, retrying once with a fresh token after
   * a `403` when the token is a function. A string token never retries.
   */
  async #authedRequest(
    name: string,
    buildInit: (token: string) => RequestInit,
    readBody: BodyReadMode,
  ): Promise<VaultAnswer> {
    const url = this.#dataUrl(name);
    const used = this.#currentToken;
    const generation = this.#generation;
    const res = await this.#request(url, buildInit(used), readBody, false, used);
    if (res.status !== HTTP_FORBIDDEN || typeof this.#tokenSource !== 'function') {
      return res;
    }
    const token = await this.#refreshToken(used, generation);
    if (token === null) return res;
    const retry = await this.#request(url, buildInit(token), readBody, false, token);
    if (
      retry.status === HTTP_FORBIDDEN &&
      generation === this.#generation &&
      token === this.#currentToken
    ) {
      // The newest token was refused as well: wait before asking again.
      this.#refusedAt = this.#clock();
    }
    return retry;
  }

  /**
   * The token to retry with after a `403` for `used`: the current one when
   * another call replaced `used` meanwhile, otherwise a new one from the token
   * function. `null` when the wait after a refused token is running, or when
   * a `disconnect()` came after the request of `generation` started.
   */
  async #refreshToken(used: string, generation: number): Promise<string | null> {
    if (this.#currentToken !== used) return this.#currentToken;
    if (generation !== this.#generation) return null;
    if (this.#refusedAt !== undefined && this.#clock() - this.#refusedAt < TOKEN_RETRY_WAIT_MS) {
      return null;
    }
    const shared = this.#requestBound ? null : this.#tokenFetch;
    const token = await (shared ?? this.#startTokenFetch());
    return generation === this.#generation ? token : null;
  }

  /** Starts one token-function call, sharing it unless `requestBound`. */
  #startTokenFetch(): Promise<string> {
    const generation = this.#generation;
    const promise = this.#fetchTokenOnce(generation);
    if (!this.#requestBound) {
      this.#tokenFetch = promise;
      const clear = (): void => {
        if (this.#tokenFetch === promise) this.#tokenFetch = null;
      };
      void promise.then(clear, clear);
    }
    return promise;
  }

  /** Calls the token function once, bounded, and stores a good answer. */
  async #fetchTokenOnce(generation: number): Promise<string> {
    const source = this.#tokenSource;
    if (typeof source !== 'function') {
      throw new Error('Vault token function failed: no token function is configured.');
    }
    const timeoutError = new Error(
      `Vault token function did not answer within ${this.#timeoutMs} ms`,
    );
    let answer: unknown;
    try {
      answer = await withDeadline(() => Promise.resolve(source()), {
        timeoutMs: this.#timeoutMs,
        onTimeout: () => timeoutError,
        ...(this.#timing !== undefined && { timing: this.#timing }),
      });
    } catch (error) {
      const message =
        error === timeoutError
          ? `Vault token function failed: ${timeoutError.message}`
          : `Vault token function failed: ${errorClassName(error)}`;
      // eslint-disable-next-line preserve-caught-error -- only the class name is kept: the message may hold a token
      throw new Error(message);
    }
    const token = checkTokenAnswer(answer);
    if (generation === this.#generation) this.#currentToken = token;
    return token;
  }

  /** Builds the KV v2 data URL for a secret path. */
  #dataUrl(name: string): string {
    return `${this.#address}/v1/${this.#mount}/data/${secretPath(name)}`;
  }
}
