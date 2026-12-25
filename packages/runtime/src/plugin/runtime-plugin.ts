/**
 * RuntimePlugin — registers {@linkcode IRuntimeServices} under
 * `CAPABILITIES.RUNTIME` and {@linkcode IHttpAdapter} under
 * `CAPABILITIES.HTTP_ADAPTER` so every other plugin can rely on runtime-agnostic
 * services and HTTP server capabilities.
 *
 * @module
 */

import type {
  IHttpAdapter,
  ILogger,
  IPlugin,
  IPluginContext,
  RuntimePlatform,
} from '@setu-ts/common';
import { CAPABILITIES, isPromiseLike, PLUGIN_PRIORITY } from '@setu-ts/common';

import { createLocalDiagnosticsListenerFactory } from '../diagnostics/local-diagnostics-listener.ts';

import { detectRuntime } from '../detector/runtime-detector.ts';
import type { HttpAdapterOptions, Http2TlsOptions } from '../adapters/shared/adapter-options.ts';
import type { RuntimeAdapterFactories } from '../adapters/shared/runtime-services-factory.ts';
import { createRuntimeServices } from '../adapters/shared/runtime-services-factory.ts';
import { DenoHttpAdapter } from '../adapters/deno/deno-http-adapter.ts';
import { NodeHttpAdapter } from '../adapters/node/node-http-adapter.ts';
import { BunHttpAdapter } from '../adapters/bun/bun-http-adapter.ts';
import { CloudflareWorkersHttpAdapter } from '../adapters/workers/cf-http-adapter.ts';
import { VERSION } from '../version.ts';

/**
 * Options for {@linkcode RuntimePlugin}.
 */
export interface RuntimeOptions {
  /**
   * Force a specific platform instead of auto-detecting.
   * Useful for testing or when running in an environment where detection
   * might be ambiguous.
   */
  platform?: RuntimePlatform;
  /**
   * Override runtime adapter factories for testing. When provided, the plugin
   * uses these instead of the real adapter factories, allowing unit tests to
   * run without OS permissions or real runtime globals.
   *
   * @internal
   */
  adapters?: RuntimeAdapterFactories;
  /**
   * Override HTTP adapter factories for testing. When provided, the plugin
   * uses these instead of the default HTTP adapters, allowing unit tests to
   * inject fake HTTP adapters.
   *
   * @internal
   */
  httpAdapters?: HttpAdapterFactories;
  /**
   * The Cloudflare Workers `env` record. There is no ambient environment on
   * the edge, so without this `runtime.env` is empty on Workers and
   * `ConfigPlugin` reads nothing.
   *
   * Pass what the platform provides — `import { env } from 'cloudflare:workers'`
   * — and only its **string** entries populate `runtime.env`. Object bindings
   * (KV, R2, D1, …) are published separately by `CloudflarePlugin` under
   * `CAPABILITIES.CLOUDFLARE`, because `IRuntimeServices.env` is contracted as
   * a string record.
   *
   * Ignored on Deno, Node, and Bun.
   *
   * @example
   * ```typescript
   * import { env } from 'cloudflare:workers';
   *
   * const app = createApplication({ plugins: [RuntimePlugin({ env })] });
   * ```
   * @since 0.2.0
   */
  env?: Readonly<Record<string, unknown>>;
  /**
   * The platform's `waitUntil` on Cloudflare Workers: pass the module import
   * (`import { waitUntil } from 'cloudflare:workers'`), never one request's
   * `ctx.waitUntil`, since the application serves every request. It becomes
   * `IRuntimeServices.waitUntil`, which keeps the kernel's `ctx.defer` cleanups
   * alive after a client leaves (up to the platform's 30 seconds), and which
   * `CloudflarePlugin` uses when its own `waitUntil` is omitted. Ignored on
   * Deno, Node and Bun.
   *
   * @example
   * ```typescript
   * import { env, waitUntil } from 'cloudflare:workers';
   *
   * const app = createApplication({ plugins: [RuntimePlugin({ env, waitUntil })] });
   * ```
   * @since 0.14.0
   */
  waitUntil?: (promise: Promise<unknown>) => void;
  /**
   * Maximum request-body size, in bytes, enforced where the body is read.
   * Omitted, the read is unbounded — the released behaviour, byte for byte.
   *
   * This is the layer no request header can switch off for the framework's own
   * body readers (`bytes()`, `text()`, `json()`, `formData()`).
   * `ctx.request.raw.body`, the undisturbed web `Request` stream, is not bounded
   * by it, so a handler that streams `raw.body` must bound that read itself
   * (on Bun, the server's own `maxRequestBodySize` still applies to it).
   * `HttpSecurityPlugin({ requestSize: { maxBodySize } })` refuses on a
   * DECLARED `Content-Length` before anything is read, which is cheaper and
   * reports earlier — but a chunked request declares no length, and since M87
   * made the body lazy the read happens inside the handler, after every
   * middleware has returned. So a chunked body can only be bounded here.
   *
   * The two knobs exist because the mapping runs before any plugin and there
   * is no channel between them: `mapWebRequestToFrameworkRequest` receives a
   * `Request` and nothing else. Set both to the same value: a higher one here
   * admits an undeclared body larger than `maxBodySize`.
   *
   * `IRequest.bodyStream()` applies the same cap to a streamed read, and
   * `bodyStream({ maxBytes })` replaces it for that one read.
   *
   * A body past the cap rejects with `RequestBodyTooLargeError`, branded with
   * a `413` status hint, so an application running `errorHandler` answers
   * `413 Payload Too Large` in its configured format. With no `errorHandler`
   * registered the brand has no reader and the kernel's opaque `500` answers
   * instead, which is how every other status hint behaves.
   *
   * **`0` means "refuse every request that carries a body"**, not "disabled" —
   * unlike `maxDepth`, `maxNodes`, `maxBatchSize` and `documentCacheSize`
   * elsewhere in this framework, where `0` disables the check. Omit the option
   * for unbounded; there is exactly one way to say that. A value that is not a
   * non-negative integer — a negative, a fraction, or the `NaN` that
   * `Number(env.MAX_BODY_BYTES)` yields for an unset or misspelled variable —
   * **throws here** rather than being accepted: `NaN` would make every
   * comparison against the cap `false` and silently disable the bound, which is
   * the one failure a size limit must not have.
   *
   * @example
   * ```typescript
   * RuntimePlugin({ maxBodyBytes: 10 * 1024 * 1024 })
   * ```
   * @since 0.5.0
   */
  maxBodyBytes?: number;
  /**
   * Serve HTTP/2 beside HTTP/1.1 on the application's port.
   *
   * - `true` — cleartext: HTTP/2 with prior knowledge (h2c, what gRPC clients
   *   and service-to-service callers speak) and HTTP/1.1 on ONE port. Each new
   *   connection is classified by its first bytes; one that has not shown
   *   whether it speaks HTTP/2 within 10 s is closed.
   * - `{ key, cert }` — TLS with ALPN: `h2` for clients that offer it,
   *   HTTP/1.1 for the rest, on one port.
   *
   * Per runtime: **Node** serves both modes. **Bun** switches from `Bun.serve`
   * to the Node adapter on `node:http2` while this is set, so WebSockets there
   * need the optional `ws` peer, as on Node. **Deno** already answers h2c and
   * HTTP/1.1 on one port, so `true` changes nothing; `{ key, cert }` passes
   * them to `Deno.serve`. **Workers**: ignored — the edge terminates HTTP/2
   * and HTTP/3, and there is no listener.
   *
   * HTTP/2 is what native gRPC needs: response trailers are written only on
   * an HTTP/2 connection to the Node adapter, so that is where
   * `GrpcPlugin` serves `application/grpc`.
   *
   * An empty `key` or `cert` throws here.
   *
   * @example
   * ```typescript
   * RuntimePlugin({ http2: true })
   * RuntimePlugin({ http2: { key: env.TLS_KEY, cert: env.TLS_CERT } })
   * ```
   * @since 0.13.0
   */
  http2?: true | Http2TlsOptions;
}

/**
 * Map of platform → HTTP adapter factory. Used internally for dependency injection.
 */
export interface HttpAdapterFactories {
  deno?: (options?: HttpAdapterOptions) => IHttpAdapter;
  node?: (options?: HttpAdapterOptions) => IHttpAdapter;
  bun?: (options?: HttpAdapterOptions) => IHttpAdapter;
  'cloudflare-workers'?: (options?: HttpAdapterOptions) => IHttpAdapter;
}

// Each factory takes the adapter options the plugin resolved. The parameter is
// optional, so an injected zero-argument fake — which is what every test in
// this repository supplies — stays assignable.
const defaultHttpAdapters: HttpAdapterFactories = {
  deno: (options) => new DenoHttpAdapter(undefined, options),
  node: (options) => new NodeHttpAdapter(undefined, undefined, options),
  bun: (options) => new BunHttpAdapter(undefined, options),
  'cloudflare-workers': (options) => new CloudflareWorkersHttpAdapter(undefined, options),
};

/**
 * Creates the RuntimePlugin that provides runtime-agnostic services and HTTP adapter.
 *
 * This plugin must be registered in every application. It has the highest
 * priority so its services are available to all other plugins during
 * registration.
 *
 * @param options - Optional configuration
 * @returns The runtime plugin
 * @throws {Error} If no HTTP adapter is available for the platform
 */
export function RuntimePlugin(options?: RuntimeOptions): IPlugin {
  const platform: RuntimePlatform = options?.platform ?? detectRuntime();
  const runtimeAdapters = options?.adapters;
  const httpAdapters = options?.httpAdapters ?? defaultHttpAdapters;
  const workerEnv = options?.env;
  const workerWaitUntil = options?.waitUntil;
  const maxBodyBytes = options?.maxBodyBytes;
  const http2 = options?.http2;

  // Validated at FACTORY time, before an application exists: an
  // out-of-domain cap is a configuration mistake, and `NaN` in particular
  // fails OPEN — `total + n > NaN` is always `false`, so the bound would
  // silently never fire. `Number()` of an unset env var is exactly `NaN`,
  // which is the likeliest way this value is supplied in a deployment.
  // `Infinity` is rejected too: omitting the option already means unbounded,
  // so there is one way to say it rather than two.
  if (maxBodyBytes !== undefined && (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 0)) {
    throw new Error(
      `RuntimePlugin: maxBodyBytes must be a non-negative integer, received ` +
        `${String(maxBodyBytes)}. Omit the option for an unbounded body read; ` +
        `note that 0 refuses every request carrying a body.`,
    );
  }

  if (
    http2 !== undefined &&
    http2 !== true &&
    (typeof http2.key !== 'string' ||
      http2.key === '' ||
      typeof http2.cert !== 'string' ||
      http2.cert === '')
  ) {
    // The key itself is never echoed: this message can reach a log.
    throw new TypeError(
      'RuntimePlugin: http2 TLS options need a non-empty PEM `key` and `cert`; pass `true` ' +
        'for cleartext HTTP/2.',
    );
  }

  // Bun's own server speaks no HTTP/2; `node:http2` does on Bun, trailers and
  // full duplex included (probed), so the Node adapter serves Bun while
  // `http2` is set.
  const adapterPlatform: RuntimePlatform =
    platform === 'bun' && http2 !== undefined ? 'node' : platform;

  return {
    name: 'runtime',
    version: VERSION,
    provides: [
      CAPABILITIES.RUNTIME,
      CAPABILITIES.HTTP_ADAPTER,
      CAPABILITIES.LOCAL_DIAGNOSTICS_LISTENER,
    ],
    priority: PLUGIN_PRIORITY.HIGHEST,

    register(ctx: IPluginContext): void {
      // Register runtime services. Built through the shared factory rather than
      // a second copy of the platform → adapter map, so a caller that needs
      // services before start() (config resolution) gets the same resolution
      // this plugin does.
      const services = createRuntimeServices({
        platform,
        // `exactOptionalPropertyTypes`: omit each entirely rather than passing
        // undefined, so the factory's own defaults apply.
        ...(runtimeAdapters === undefined ? {} : { adapters: runtimeAdapters }),
        ...(workerEnv === undefined ? {} : { env: workerEnv }),
        ...(workerWaitUntil === undefined ? {} : { waitUntil: workerWaitUntil }),
      });
      ctx.services.register(CAPABILITIES.RUNTIME, services);

      // Last-resort reporter for a server-side fault an adapter cannot answer
      // with a response — a Node WebSocket handshake with `ws` absent or `ws`
      // itself throwing — and for a request refused before routing on Node, Deno
      // and Bun. Resolved at CALL time rather than registration time: this
      // plugin registers first (HIGHEST priority), so a logger mounted later is
      // the one that must see it, and before that the runtime's own stderr sink
      // does. Guarded: reporting must never turn an already failing request into
      // a crashed one.
      const reportError = (record: Readonly<Record<string, unknown>>): void => {
        try {
          if (ctx.services.has(CAPABILITIES.LOGGER)) {
            // The logger method itself is the level, so neither the level nor
            // the message belongs in the metadata.
            const metadata = Object.fromEntries(
              Object.entries(record).filter(([key]) => key !== 'msg' && key !== 'level'),
            );
            const logger = ctx.services.get<ILogger>(CAPABILITIES.LOGGER);
            // A statement (a ceiling the runtime cannot honour, no GOAWAY) is a
            // warning; anything else the adapter reports is a fault.
            const written: unknown =
              record['level'] === 'warn'
                ? logger.warn(String(record['msg']), metadata)
                : logger.error(String(record['msg']), metadata);
            // An `async` method that rejects would end the process.
            if (isPromiseLike(written)) Promise.resolve(written).catch(() => {});
            return;
          }
          services.reportError?.(record);
        } catch {
          // A broken logger or sink must not replace the original failure.
        }
      };

      // Register HTTP adapter
      const httpAdapterFactory = (
        httpAdapters as Record<
          string,
          ((adapterOptions?: HttpAdapterOptions) => IHttpAdapter) | undefined
        >
      )[adapterPlatform];
      if (httpAdapterFactory === undefined) {
        throw new Error(`No HTTP adapter for platform: ${adapterPlatform}`);
      }
      // `exactOptionalPropertyTypes`: omit the member entirely when unset, so
      // an adapter reading `options?.maxBodyBytes` sees the same `undefined`
      // either way and no caller can pass an explicit `undefined`.
      const httpAdapter = httpAdapterFactory({
        ...(maxBodyBytes === undefined ? {} : { maxBodyBytes }),
        ...(http2 === undefined ? {} : { http2 }),
        reportError,
      });
      ctx.services.register(CAPABILITIES.HTTP_ADAPTER, httpAdapter);

      // Register the runtime-owned local diagnostics listener factory (M98b).
      // One factory per application: it permits one active loopback listener
      // on Deno and Node and refuses unsupported platforms before any bind.
      // The close hook releases an open listener on the normal shutdown path
      // AND the failed-startup path — the kernel runs close hooks from both —
      // so a connector's bind can never outlive the application that allowed
      // it. The connector registers its own revoke hooks for session state;
      // this hook is the socket's last line of defense.
      const listenerFactory = createLocalDiagnosticsListenerFactory(platform);
      ctx.services.register(CAPABILITIES.LOCAL_DIAGNOSTICS_LISTENER, listenerFactory);
      // NOT optional-chained: `IPluginContext.lifecycle` and `onClose` are
      // REQUIRED contract members (common/src/plugin.ts), and every other
      // `ctx.lifecycle.on*` call in this repository reads them directly. An
      // optional chain here would fail OPEN — silently skipping the socket's
      // last line of defense against a context that violates the contract —
      // and could only ever be exercised by a test double that omits it.
      ctx.lifecycle.onClose(() => listenerFactory.closeActive());
    },
  };
}
