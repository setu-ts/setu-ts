/**
 * Construction options shared by every HTTP adapter, and the readers that
 * check them for `RuntimePlugin` and for each exported adapter constructor.
 *
 * @module
 */

import { optionChecks } from '@setu-ts/common';
import type { IHttpAdapter } from '@setu-ts/common';

const checks = optionChecks('runtime');

/** The largest port a listener can bind. */
const MAX_PORT = 65_535;

/**
 * Reads the request-body cap for every place that accepts it: `RuntimePlugin`
 * and each exported adapter constructor refuse the same values. `0` refuses
 * every body; omitting the option leaves the read unbounded.
 *
 * @param value - The cap in bytes, or `undefined` for none
 * @returns The checked cap
 * @throws {TypeError} When the cap is not a number
 * @throws {RangeError} When the cap is not a whole number from 0 up
 * @since 0.15.0
 */
export function readMaxBodyBytes(value: number | undefined): number | undefined {
  return checks.number('maxBodyBytes', value, {
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
    integer: true,
  });
}

/**
 * Reads {@linkcode HttpAdapterOptions.http2}: `true` for cleartext HTTP/2, or
 * `{ key, cert }` for TLS, where each is a non-empty PEM text. The key itself
 * is never echoed: this message can reach a log.
 *
 * @param value - The option as given
 * @returns `true`, the checked TLS material, or `undefined` when omitted
 * @throws {TypeError} For any other value
 * @since 0.15.0
 */
export function readHttp2(
  value: true | Http2TlsOptions | undefined,
): true | Http2TlsOptions | undefined {
  if (value === undefined || value === true) return value;
  const key = value?.key;
  const cert = value?.cert;
  if (typeof key !== 'string' || key === '' || typeof cert !== 'string' || cert === '') {
    throw new TypeError(
      'runtime: http2 TLS options need a non-empty PEM `key` and `cert`; pass `true` ' +
        'for cleartext HTTP/2.',
    );
  }
  return { key, cert };
}

/**
 * Reads the adapter options once, as `RuntimePlugin` and every exported
 * adapter constructor receive them: an absent member stays absent.
 *
 * @param options - The options as given
 * @returns The checked options
 * @throws {TypeError} When a member has the wrong type
 * @throws {RangeError} When `maxBodyBytes` is out of range
 * @since 0.15.0
 */
export function readAdapterOptions(options: HttpAdapterOptions | undefined): HttpAdapterOptions {
  checks.object('options', options);
  const maxBodyBytes = readMaxBodyBytes(options?.maxBodyBytes);
  const reportError = checks.func('reportError', options?.reportError);
  const http2 = readHttp2(options?.http2);
  return {
    ...(maxBodyBytes === undefined ? {} : { maxBodyBytes }),
    ...(reportError === undefined ? {} : { reportError }),
    ...(http2 === undefined ? {} : { http2 }),
  };
}

/**
 * Reads the arguments of `listen` for every adapter: a port from 0 to 65535
 * and, when given, a hostname. Each adapter reads them before it serves.
 *
 * @param port - The port as given
 * @param hostname - The hostname as given, if any
 * @returns The checked port and hostname
 * @throws {TypeError} When the port is not a number or the hostname is not text
 * @throws {RangeError} When the port is not a whole number from 0 to 65535
 * @since 0.15.0
 */
export function readListenArgs(
  port: number,
  hostname: string | undefined,
): { readonly port: number; readonly hostname?: string } {
  const checkedPort = checks.required.number('port', port, {
    min: 0,
    max: MAX_PORT,
    integer: true,
  });
  const checkedHostname = checks.text('hostname', hostname);
  return {
    port: checkedPort,
    ...(checkedHostname === undefined ? {} : { hostname: checkedHostname }),
  };
}

/**
 * Map of platform → HTTP adapter factory. Used internally for dependency
 * injection.
 *
 * @since 0.15.0
 */
export interface HttpAdapterFactories {
  /** Factory for Deno. */
  deno?: (options?: HttpAdapterOptions) => IHttpAdapter;
  /** Factory for Node.js. */
  node?: (options?: HttpAdapterOptions) => IHttpAdapter;
  /** Factory for Bun. */
  bun?: (options?: HttpAdapterOptions) => IHttpAdapter;
  /** Factory for Cloudflare Workers. */
  'cloudflare-workers'?: (options?: HttpAdapterOptions) => IHttpAdapter;
}

/**
 * Reads the HTTP adapter factories `RuntimePlugin` may be given: one function
 * per platform name. An absent member stays absent.
 *
 * @param value - The factories as given
 * @returns The checked factories, or `undefined` when left out
 * @throws {TypeError} When the map is not an object or a member is not a function
 * @since 0.15.0
 */
export function readHttpAdapterFactories(
  value: HttpAdapterFactories | undefined,
): HttpAdapterFactories | undefined {
  const given = checks.object('httpAdapters', value);
  if (given === undefined) return undefined;
  const deno = checks.func('httpAdapters.deno', given.deno);
  const node = checks.func('httpAdapters.node', given.node);
  const bun = checks.func('httpAdapters.bun', given.bun);
  const workers = checks.func('httpAdapters.cloudflare-workers', given['cloudflare-workers']);
  return {
    ...(deno === undefined ? {} : { deno }),
    ...(node === undefined ? {} : { node }),
    ...(bun === undefined ? {} : { bun }),
    ...(workers === undefined ? {} : { 'cloudflare-workers': workers }),
  };
}

/**
 * Options every {@linkcode IHttpAdapter} implementation in this package
 * accepts, supplied by `RuntimePlugin` when it constructs one.
 *
 * They are grouped into an object rather than appended as another positional
 * parameter because the four adapters already take different leading arguments
 * (an injected serve host, a `ws` module, a WebSocket host), so a positional
 * addition would sit at a different index in each.
 *
 * @since 0.5.0
 */
export interface HttpAdapterOptions {
  /**
   * Maximum request-body size, in bytes, enforced where the body is actually
   * read. Omitted, the read is unbounded — the released behaviour.
   *
   * This is the layer a request header cannot switch off.
   * `HttpSecurityPlugin({ requestSize: { maxBodySize } })` refuses on a
   * declared `Content-Length` before anything is read, which is cheaper and
   * reports earlier; a chunked request declares no length, so only the read
   * itself can bound it. Set both to the same value: a higher one here admits
   * an undeclared body larger than `maxBodySize`.
   *
   * It does not bound `ctx.request.raw.body` on any runtime; on Bun, Bun's own
   * server body limit (`maxRequestBodySize`) still applies to it.
   *
   * @since 0.5.0
   */
  readonly maxBodyBytes?: number;

  /**
   * Last-resort sink for a server-side fault the adapter cannot answer with a
   * response, for a setting the platform cannot honour and, except on Workers,
   * for a request refused before routing. Supplied by
   * `RuntimePlugin`, which resolves it at call time: the registered logger when
   * there is one, else `IRuntimeServices.reportError`. Omitted, the adapter
   * stays silent.
   *
   * The record is already sanitized by the caller — a `serializeError` spread
   * or a fixed reason, with no request data — so a sink that writes it verbatim
   * cannot leak a request payload.
   *
   * @param record - The already sanitized diagnostic
   * @since 0.10.0
   */
  readonly reportError?: (record: Readonly<Record<string, unknown>>) => void;

  /**
   * Serve HTTP/2 beside HTTP/1.1 on the same port. Supplied by `RuntimePlugin`
   * from {@linkcode RuntimeOptions.http2}; see there for each runtime.
   * @since 0.13.0
   */
  readonly http2?: true | Http2TlsOptions;
}

/**
 * TLS material for `RuntimePlugin({ http2: { key, cert } })`: HTTP/2 over TLS,
 * negotiated by ALPN, with HTTP/1.1 on the same port for clients that do not
 * offer `h2`.
 * @since 0.13.0
 */
export interface Http2TlsOptions {
  /** The private key, PEM-encoded. Never logged or reported. */
  readonly key: string;
  /** The certificate chain, PEM-encoded. */
  readonly cert: string;
}
