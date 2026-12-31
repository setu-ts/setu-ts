/**
 * `KubernetesProvider` — reads EndpointSlices from the API server.
 *
 * @module
 */
import { withDeadline, resolveProbeTiming } from '@setu-ts/common';
import type { IRuntimeServices, ServiceInstance, Unsubscribe } from '@setu-ts/common';
import type { DiscoveryProvider, IDiscoveryHttp } from '../interfaces/index.ts';
import { checks, readKubernetesOptions } from '../option-checks.ts';
import { DiscoveryUnavailableError } from '../errors.ts';
import { headerSafeToken } from '../http/header-token.ts';
import { watchKubernetesService } from './kubernetes-watch.ts';

/** Where the projected service-account token is mounted in every pod. */
export const TOKEN_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/token';

/**
 * How long a token read from disk is reused.
 *
 * Kubernetes rotates projected service-account tokens roughly hourly, so a
 * token read once at registration stops working while the pod is still
 * healthy — a failure that appears hours after a green deploy. Re-reading per
 * request behind this memo bounds the file I/O to one read a minute.
 */
const TOKEN_TTL_MS = 60_000;

/** One `endpoints[]` entry of an EndpointSlice. */
interface SliceEndpoint {
  readonly addresses?: readonly string[];
  readonly conditions?: { readonly ready?: boolean };
}

/** One `ports[]` entry of an EndpointSlice. */
interface SlicePort {
  readonly name?: string;
  readonly port?: number;
}

/** One EndpointSlice. */
interface EndpointSlice {
  readonly endpoints?: readonly SliceEndpoint[];
  readonly ports?: readonly SlicePort[];
}

/** An EndpointSlice list response. */
interface SliceList {
  readonly items?: readonly EndpointSlice[];
  readonly metadata?: { readonly resourceVersion?: string };
}

/** Constructor options. */
export interface KubernetesProviderOptions {
  /** Namespace the services live in. */
  readonly namespace: string;
  /** API server base URL, already resolved from options or the environment. */
  readonly apiServer: string;
  /** Bearer token used verbatim; absent means read the projected token file. */
  readonly token?: string;
  /** Selects the `ports[]` entry by name. */
  readonly portName?: string;
  /** Whether resolved instances speak TLS. */
  readonly secure?: boolean;
}

/**
 * Reads EndpointSlices for a service.
 *
 * @since 0.2.0
 */
export class KubernetesProvider implements DiscoveryProvider {
  /** Backend id. */
  readonly kind = 'kubernetes';

  readonly #options: KubernetesProviderOptions;
  readonly #http: IDiscoveryHttp;
  readonly #runtime: IRuntimeServices;
  #cachedToken: { value: string; stampMs: number } | null = null;

  /**
   * @param options - Namespace, API server, token, and port selection
   * @param http - The HTTP seam
   * @param runtime - Supplies the monotonic clock, timers, and `fs`
   */
  constructor(options: KubernetesProviderOptions, http: IDiscoveryHttp, runtime: IRuntimeServices) {
    const checked = readKubernetesOptions(options);
    const apiServer = checks.required.text('apiServer', checked.apiServer);
    this.#options = {
      namespace: checked.namespace,
      apiServer,
      ...(checked.token === undefined ? {} : { token: checked.token }),
      ...(checked.portName === undefined ? {} : { portName: checked.portName }),
      ...(checked.secure === undefined ? {} : { secure: checked.secure }),
    };
    this.#http = http;
    this.#runtime = runtime;
  }

  /**
   * Builds the EndpointSlice list URL for a service.
   *
   * @param serviceName - Logical service name
   * @param extra - Extra query parameters (the watch adds its own)
   * @returns The absolute URL
   */
  listUrl(serviceName: string, extra?: Readonly<Record<string, string>>): string {
    const params = new URLSearchParams({
      labelSelector: `kubernetes.io/service-name=${serviceName}`,
      ...extra,
    });
    return (
      `${this.#options.apiServer}/apis/discovery.k8s.io/v1/namespaces/` +
      `${encodeURIComponent(this.#options.namespace)}/endpointslices?${params}`
    );
  }

  /**
   * Resolves the bearer token, reading the projected file when no explicit
   * token was configured.
   *
   * @param signal - Caller cancellation; abandoned reads never update the token memo
   * @returns The `Authorization` header value
   * @throws {DiscoveryUnavailableError} If the projected token file does not
   * exist (not running in a pod); configure token and apiServer explicitly.
   * Any other read failure is rethrown unchanged. Also when the token holds a
   * character an HTTP header value cannot carry, with a fixed message that
   * never contains the token (M139f audit M1)
   */
  async authHeader(signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    if (this.#options.token !== undefined) {
      return bearer(this.#options.token);
    }
    const now = this.#runtime.hrtime();
    if (this.#cachedToken !== null && now - this.#cachedToken.stampMs < TOKEN_TTL_MS) {
      return bearer(this.#cachedToken.value);
    }
    // `createProvider` refuses this configuration at startup, but this class is
    // exported, so a caller constructing it directly reaches here. Checking
    // again costs nothing and turns a bare `TypeError` on `undefined.readFile`
    // into the same typed error the factory raises.
    const fs = this.#runtime.fs;
    if (fs === undefined) {
      throw new DiscoveryUnavailableError(
        "The 'kubernetes' discovery provider needs either an explicit token option " +
          'or IRuntimeServices.fs to read the projected service-account token, and ' +
          'this runtime supplies neither.',
      );
    }
    let bytes: Uint8Array;
    try {
      bytes = await fs.readFile(TOKEN_PATH);
    } catch (cause) {
      // Only an ABSENT file means "not in a pod" — a configuration fault with
      // a named remedy (V10-44). Any other read failure inside a pod (EIO, a
      // permission blip during rotation) is rethrown unchanged, so the service
      // still answers it as a temporary outage rather than a misconfiguration.
      if (!isMissingFile(cause)) throw cause;
      throw new DiscoveryUnavailableError(
        `Cannot read Kubernetes token file ${TOKEN_PATH}; set the token and apiServer options outside a pod.`,
        { cause },
      );
    }
    const value = new TextDecoder().decode(bytes).trim();
    const header = bearer(value);
    if (!signal?.aborted && (this.#cachedToken === null || this.#cachedToken.stampMs <= now)) {
      this.#cachedToken = { value, stampMs: now };
    }
    return header;
  }

  /**
   * Maps an EndpointSlice list onto instances.
   *
   * @param body - The parsed list response
   * @param serviceName - The service the slices belong to
   * @returns The mapped instances
   * @throws {DiscoveryUnavailableError} If several ports exist and none was named,
   *   or if `portName` is set, no slice has that port, and some slice declares a port
   */
  mapSlices(body: unknown, serviceName: string): readonly ServiceInstance[] {
    const list = body as SliceList;
    const items = list.items ?? [];
    // Keyed by address and port: while slices are rebalanced, Kubernetes may list
    // one endpoint in two of them, and clients must count it once.
    const instances = new Map<string, ServiceInstance>();
    const declaredNames: string[] = [];
    let foundNamedPort = false;

    for (const slice of items) {
      for (const entry of slice.ports ?? []) {
        if (entry.port === undefined) continue;
        const name = entry.name || '<unnamed>';
        if (!declaredNames.includes(name)) declaredNames.push(name);
      }
      const port = this.#selectPort(slice.ports ?? [], serviceName);
      if (port === null) {
        continue;
      }
      if (this.#options.portName !== undefined) foundNamedPort = true;
      for (const endpoint of slice.endpoints ?? []) {
        // The API reference states `conditions.ready` nil means TRUE, so
        // treating `undefined` as not-ready would silently discard every
        // endpoint in a slice that omits the field.
        if (endpoint.conditions?.ready === false) {
          continue;
        }
        for (const address of endpoint.addresses ?? []) {
          const id = `${address}:${port}`;
          instances.set(id, {
            id,
            serviceName,
            host: address,
            port,
            secure: this.#options.secure ?? false,
          });
        }
      }
    }
    if (this.#options.portName !== undefined && !foundNamedPort && declaredNames.length > 0) {
      throw new DiscoveryUnavailableError(
        `Service '${serviceName}' has no port named '${this.#options.portName}'; ` +
          `its ports are: ${declaredNames.join(', ')}.`,
      );
    }
    return [...instances.values()];
  }

  async resolve(serviceName: string, signal?: AbortSignal): Promise<readonly ServiceInstance[]> {
    const authorization = await this.authHeader(signal);
    signal?.throwIfAborted();
    const response = await this.#http.request(this.listUrl(serviceName), {
      headers: { Authorization: authorization },
      ...(signal !== undefined ? { signal } : {}),
    });
    if (!response.ok) {
      throw new Error(
        `Kubernetes EndpointSlice list for '${serviceName}' failed with HTTP ${response.status}`,
      );
    }
    return this.mapSlices(JSON.parse(response.text), serviceName);
  }

  /**
   * M70c: probes the API server with a `limit=1` EndpointSlice LIST through the
   * existing seam. This is the probe that makes X10-3 visible: an `UnknownIssuer`
   * TLS rejection surfaces here as `down`. 2xx means the API is reachable.
   * The runtime aborts the request after 2 s, including a hung response body.
   *
   * M139f X10-3: a failure rejects with its reason instead of resolving
   * `false`, so the service can log what is wrong (the TLS cause, the HTTP
   * status) rather than only that something is.
   *
   * @returns `true` when the API server answered 2xx
   * @throws {Error} The fetch rejection, the abort, or a non-2xx status
   */
  async isHealthy(): Promise<boolean> {
    return await withDeadline(
      async (signal) => {
        const url =
          `${this.#options.apiServer}/apis/discovery.k8s.io/v1/namespaces/` +
          `${encodeURIComponent(this.#options.namespace)}/endpointslices?limit=1`;
        const authorization = await this.authHeader(signal);
        signal.throwIfAborted();
        const response = await this.#http.request(url, {
          headers: { Authorization: authorization },
          signal,
        });
        if (!response.ok)
          throw new Error(`Kubernetes EndpointSlice probe failed with HTTP ${response.status}`);
        return true;
      },
      {
        timeoutMs: 2000,
        timing: resolveProbeTiming(this.#runtime),
        onTimeout: () =>
          new Error(
            'The Kubernetes API server did not answer the reachability probe within 2000 ms',
          ),
      },
    );
  }

  watch(
    serviceName: string,
    listener: (instances: readonly ServiceInstance[]) => void,
  ): Promise<Unsubscribe> {
    return watchKubernetesService({
      serviceName,
      listener,
      http: this.#http,
      runtime: this.#runtime,
      listUrl: (extra) => this.listUrl(serviceName, extra),
      authHeader: (signal) => this.authHeader(signal),
      map: (body) => this.mapSlices(body, serviceName),
      resourceVersionOf: (body) => (body as SliceList).metadata?.resourceVersion ?? null,
    });
  }

  /**
   * Chooses the port, refusing to guess when several exist.
   *
   * @returns The port, or `null` when the slice declares none or, with
   *   `portName` set, does not declare that port
   * @throws {DiscoveryUnavailableError} If several exist and none was named
   */
  #selectPort(ports: readonly SlicePort[], serviceName: string): number | null {
    const declared = ports.filter(
      (entry): entry is SlicePort & { port: number } => entry.port !== undefined,
    );
    if (declared.length === 0) {
      return null;
    }
    if (this.#options.portName !== undefined) {
      const named = declared.find((entry) => entry.name === this.#options.portName);
      return named?.port ?? null;
    }
    if (declared.length === 1) {
      return declared[0].port;
    }
    const names = declared.map((entry) => entry.name || '<unnamed>').join(', ');
    throw new DiscoveryUnavailableError(
      `Service '${serviceName}' exposes several ports (${names}); ` +
        "set the 'portName' option to choose one.",
    );
  }
}

/**
 * Whether a file-system rejection means the file does not exist, across the
 * runtimes `IRuntimeServices.fs` wraps: Node sets `code: 'ENOENT'`, Deno throws
 * `Deno.errors.NotFound`, and the Bun adapter rejects with an `ENOENT: …`
 * message.
 *
 * @param error - The rejection from `fs.readFile`
 * @returns `true` when the file is absent
 * @internal
 */
export function isMissingFile(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const { code, name, message } = error as { code?: unknown; name?: unknown; message?: unknown };
  return (
    code === 'ENOENT' ||
    name === 'NotFound' ||
    (typeof message === 'string' && message.startsWith('ENOENT'))
  );
}

/**
 * Builds the `Authorization` value through {@linkcode headerSafeToken}, so a
 * token `fetch` would reject never reaches its error (M139f audit M1).
 *
 * @param token - The configured or projected token
 * @returns `Bearer <token>`
 * @throws {DiscoveryUnavailableError} When the token holds a character outside
 *   visible ASCII
 */
function bearer(token: string): string {
  return `Bearer ${headerSafeToken(
    token,
    'The Kubernetes service-account token contains a character an HTTP header cannot carry; ' +
      'check the token option or the projected token file.',
  )}`;
}
