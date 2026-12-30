/**
 * Internal ports and injectable seams of the service discovery plugin.
 *
 * @module
 */
import type { ServiceInstance, Unsubscribe } from '@setu-ts/common';

/**
 * A discovery backend.
 *
 * The plugin's caching, balancing, and ejection all sit above this port, so a
 * provider only has to answer "who is running this service" and, where its
 * backend supports it, "tell me when that changes".
 *
 * @since 0.2.0
 */
export interface DiscoveryProvider {
  /** Backend id, surfaced by the health indicator. */
  readonly kind: string;

  /**
   * Reads the current instance list for a service.
   *
   * @param serviceName - Logical service name
   * @param signal - Aborted when the read bound fires
   * @returns Every instance the backend reports, possibly empty
   * @throws {Error} If the backend cannot be read
   */
  resolve(serviceName: string, signal?: AbortSignal): Promise<readonly ServiceInstance[]>;

  /**
   * Subscribes to instance-list changes.
   *
   * Push-based where the backend supports it, interval-polled where it does
   * not. The listener always receives the full list.
   *
   * @param serviceName - Logical service name
   * @param listener - Called with the full instance list on every change
   * @returns Unsubscribe function that stops the underlying watch
   */
  watch(
    serviceName: string,
    listener: (instances: readonly ServiceInstance[]) => void,
  ): Promise<Unsubscribe>;

  /**
   * Registers this application instance with the backend.
   *
   * Present on Consul, and on a custom provider that implements it; configuring
   * `selfRegistration` without it throws `SelfRegistrationNotSupportedError`.
   * The plugin calls it before the socket is bound, so a custom implementation
   * must apply `registration.check` itself: until that check passes, its
   * backend must not hand the instance to callers.
   *
   * @param registration - What to advertise
   */
  registerSelf?(registration: SelfRegistration): Promise<void>;

  /**
   * Removes this application instance from the backend.
   *
   * @param registration - The registration to remove
   */
  deregisterSelf?(registration: SelfRegistration): Promise<void>;

  /**
   * M70c: reports whether the discovery backend is reachable right now, for the
   * plugin's health indicator.
   *
   * DNS reports its last lookup outcome, including an abandoned lookup.
   * Optional: a custom provider with no meaningful liveness check omits it, and the
   * indicator then relies on the service's `everResolved` state. This answers a
   * fact (reachability), not a policy: the indicator owns the `up`/`degraded`/
   * `down` mapping.
   *
   * A provider may reject with the reason instead of resolving `false`; the
   * service logs that reason once per outage at `warn` (and the recovery at
   * `info`) and counts the rejection as unreachable. The Kubernetes provider
   * (since 0.13.0) and the DNS provider (since 0.14.0) reject this way.
   *
   * Only an awaited answer of exactly `true` counts as reachable; any other
   * answer is reported as unreachable, as `false` is.
   *
   * @returns `true` when the backend is reachable
   * @since 0.2.0
   */
  isHealthy?(): Promise<boolean>;
}

/**
 * The health check the backend runs against this instance after registration.
 *
 * Not optional and not disable-able: self-registration happens at `onBootstrap`,
 * which runs before the socket is bound, so the instance is advertised for a
 * short window before it can serve. That window is harmless only because the
 * backend marks a newly registered service critical until its first check
 * passes and every read filters on passing instances — which makes the check
 * load-bearing rather than a convenience.
 *
 * @since 0.2.0
 */
export interface SelfRegistrationCheck {
  /** HTTP path the backend polls, appended to this instance's origin. */
  readonly httpPath: string;
  /** Seconds between checks. */
  readonly intervalSeconds: number;
  /** Seconds a critical service survives before the backend removes it. */
  readonly deregisterAfterSeconds: number;
}

/**
 * What this application advertises about itself.
 *
 * @since 0.2.0
 */
export interface SelfRegistration {
  /** Logical service name other applications resolve. */
  readonly serviceName: string;
  /** Instance id, stable across restarts. Defaults to `<serviceName>@<address>:<port>`, with `%` and `@` escaped as `%25` and `%40` within the name and address. */
  readonly id?: string;
  /** Address other applications should reach this instance on. */
  readonly address: string;
  /** Port other applications should reach this instance on. */
  readonly port: number;
  /** Labels to attach to the registration. */
  readonly tags?: readonly string[];
  /** Key/value metadata to attach to the registration. */
  readonly metadata?: Readonly<Record<string, string>>;
  /** The mandatory health check (defaults applied by `resolveOptions`). */
  readonly check?: SelfRegistrationCheck;
  /**
   * Milliseconds to keep serving after deregistering, before draining begins.
   *
   * The point of the delay is propagation: callers that already hold a stale
   * instance list keep sending traffic for a moment after the registry forgets
   * this instance, and this window serves them normally instead of refusing.
   * Above 30 seconds, also set `app.start({ hookTimeoutMs })` higher.
   */
  readonly drainDelayMs?: number;
}

/**
 * Outlier-ejection tuning.
 *
 * @since 0.2.0
 */
export interface EjectionOptions {
  /** Failures inside the window that eject an instance. */
  readonly failureThreshold?: number;
  /** Rolling window, in milliseconds, that failures are counted over. */
  readonly windowMs?: number;
  /** How long an ejection lasts, in milliseconds. */
  readonly durationMs?: number;
  /**
   * Ceiling on the percentage of a service's instances ejected at once.
   *
   * A correlated failure — a bad deploy, a shared dependency — makes every
   * instance report failures at the same time, and ejecting all of them turns
   * a partial outage into a total one. An ejection that would push past this
   * cap simply does not happen.
   */
  readonly maxEjectionPercent?: number;
}

/**
 * One entry of a `'static'` service list.
 *
 * @since 0.2.0
 */
export interface StaticServiceDefinition {
  /** Instance id. Synthesized as `<host>:<port>` when omitted. */
  readonly id?: string;
  /** Hostname or IP literal. */
  readonly host: string;
  /** TCP port. */
  readonly port: number;
  /** Whether the instance speaks TLS. */
  readonly secure?: boolean;
  /** Relative selection weight for `'weighted-random'`. */
  readonly weight?: number;
  /** Labels. */
  readonly tags?: readonly string[];
  /** Key/value metadata. */
  readonly metadata?: Readonly<Record<string, string>>;
}

/**
 * A buffered HTTP response, as {@linkcode IDiscoveryHttp.request} returns it.
 *
 * `headers` is exposed because Consul's blocking-query protocol lives entirely
 * in the `X-Consul-Index` response header.
 *
 * @since 0.2.0
 */
export interface DiscoveryHttpResponse {
  /** Whether the status is 2xx. */
  readonly ok: boolean;
  /** HTTP status code. */
  readonly status: number;
  /** Response headers. */
  readonly headers: Headers;
  /** Response body, read to completion as text. */
  readonly text: string;
}

/**
 * A streaming HTTP response, as {@linkcode IDiscoveryHttp.stream} returns it.
 *
 * A Kubernetes watch is a chunked response that never ends while the watch is
 * open, so reading it with `text()` would never resolve.
 *
 * @since 0.2.0
 */
export interface DiscoveryHttpStream {
  /** Whether the status is 2xx. */
  readonly ok: boolean;
  /** HTTP status code. */
  readonly status: number;
  /** Response headers. */
  readonly headers: Headers;
  /** The response body, or `null` when the response carries none. */
  readonly body: ReadableStream<Uint8Array> | null;
}

/**
 * The HTTP surface the Consul and Kubernetes providers need.
 *
 * One seam with two methods rather than two seams: both providers need both a
 * buffered read and a streaming one. Injecting it is also the documented
 * escape hatch for a caller-supplied TLS configuration — an in-cluster
 * Kubernetes API server presents a CA that plain `fetch` rejects.
 *
 * @since 0.2.0
 */
export interface IDiscoveryHttp {
  /**
   * Performs a request and reads the whole body.
   *
   * A non-2xx response is returned with `ok: false`, never thrown — callers
   * decide what a 404 or a 410 means. An implementation must honour
   * `init.signal`: the reachability probe aborts after 2 s, and a transport
   * that ignores the signal leaves a hung request open.
   *
   * @param url - Absolute URL
   * @param init - Standard fetch init
   * @returns The buffered response
   */
  request(url: string, init?: RequestInit): Promise<DiscoveryHttpResponse>;

  /**
   * Performs a request and leaves the body unread.
   *
   * @param url - Absolute URL
   * @param init - Standard fetch init
   * @returns The streaming response
   */
  stream(url: string, init?: RequestInit): Promise<DiscoveryHttpStream>;
}
