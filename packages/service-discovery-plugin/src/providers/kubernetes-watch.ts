/**
 * Kubernetes watch loop.
 *
 * The watch stream is used as a change **signal**, not as a delta log: any
 * `ADDED`/`MODIFIED`/`DELETED` event triggers a fresh LIST and the listener
 * gets the full instance set. That removes the stateful slice-by-name merge
 * where hand-rolled Kubernetes clients most often go wrong, at the cost of one
 * extra LIST per change — bounded by endpoint churn, not by time.
 *
 * @module
 */
import type { IRuntimeServices, ServiceInstance, Unsubscribe } from '@setu-ts/common';
import type { IDiscoveryHttp } from '../interfaces/index.ts';
import { readJsonLines } from '../http/ndjson.ts';

/** Initial reconnect delay after a failed watch attempt. */
const INITIAL_BACKOFF_MS = 250;
/** Ceiling the reconnect delay doubles up to. */
const MAX_BACKOFF_MS = 5_000;
/** Longest wait a `Retry-After` header of the API server can ask for. */
const MAX_RETRY_AFTER_MS = 60_000;

/** One line of a watch stream. */
interface WatchEvent {
  readonly type?: string;
  readonly object?: { readonly metadata?: { readonly resourceVersion?: string } };
}

/** Everything the loop needs, all injectable. */
export interface KubernetesWatchDeps {
  /** The service being watched. */
  readonly serviceName: string;
  /** Called with the full instance list on every change. */
  readonly listener: (instances: readonly ServiceInstance[]) => void;
  /** The HTTP seam. */
  readonly http: IDiscoveryHttp;
  /** Supplies timers for the backoff sleep. */
  readonly runtime: IRuntimeServices;
  /** Builds the list/watch URL, with extra query parameters. */
  readonly listUrl: (extra?: Readonly<Record<string, string>>) => string;
  /** Resolves the `Authorization` header value under the watch's cancellation signal. */
  readonly authHeader: (signal: AbortSignal) => Promise<string>;
  /** Maps a parsed list response onto instances. */
  readonly map: (body: unknown) => readonly ServiceInstance[];
  /** Reads `metadata.resourceVersion` from a parsed list response. */
  readonly resourceVersionOf: (body: unknown) => string | null;
}

/**
 * Reads the seconds form of `Retry-After`, the only one the API server sends.
 *
 * @param headers - The refusal's headers
 * @returns The wait in milliseconds, at most a minute; 0 without a usable value
 * @internal
 */
export function retryAfterMs(headers: Headers): number {
  const value = headers.get('Retry-After')?.trim() ?? '';
  if (!/^\d+$/.test(value)) return 0;
  return Math.min(Number(value) * 1000, MAX_RETRY_AFTER_MS);
}

/**
 * Starts a watch loop and returns its unsubscribe.
 *
 * A refused watch (a role without the `watch` right, a rate limit) waits before
 * it lists and asks again: from 250 ms, doubling to 5 s, or as long as
 * `Retry-After` says when that is longer. An expired version is read again at
 * once, but only once in a row.
 *
 * @param deps - Injected collaborators
 * @returns Unsubscribe, which aborts the stream and stops the restart loop
 * @since 0.2.0
 */
export function watchKubernetesService(deps: KubernetesWatchDeps): Promise<Unsubscribe> {
  const controller = new AbortController();
  let stopped = false;
  let backoffMs = INITIAL_BACKOFF_MS;
  /** What the last refusal asked for through `Retry-After`. */
  let askedWaitMs = 0;
  /** Whether the version expired and no watch has worked since. */
  let expired = false;

  // The listener is removed when the timer wins, not just when abort fires.
  // Without that, a watch retrying against a failing API server adds one
  // permanent listener per retry to a signal that lives as long as the watch.
  const sleep = (ms: number): Promise<void> =>
    new Promise<void>((resolve) => {
      const onAbort = (): void => {
        deps.runtime.clearTimeout(handle);
        resolve();
      };
      const handle = deps.runtime.setTimeout(() => {
        controller.signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      controller.signal.addEventListener('abort', onAbort, { once: true });
    });

  /** Waits the current backoff, or longer when the server asked for it. */
  const backOff = async (): Promise<void> => {
    const ms = Math.max(backoffMs, askedWaitMs);
    askedWaitMs = 0;
    backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
    await sleep(ms);
  };

  /** Before a fresh LIST for an expired version: at once the first time, then with a wait. */
  const resyncWait = async (): Promise<void> => {
    if (expired) await backOff();
    expired = true;
  };

  /** LISTs, fires the listener, and returns the version to watch from. */
  const listAndFire = async (): Promise<string | null> => {
    const authorization = await deps.authHeader(controller.signal);
    controller.signal.throwIfAborted();
    const response = await deps.http.request(deps.listUrl(), {
      headers: { Authorization: authorization },
      signal: controller.signal,
    });
    if (!response.ok) {
      askedWaitMs = retryAfterMs(response.headers);
      throw new Error(`Kubernetes list for '${deps.serviceName}' returned HTTP ${response.status}`);
    }
    const body: unknown = JSON.parse(response.text);
    deps.listener(deps.map(body));
    return deps.resourceVersionOf(body);
  };

  const loop = async (): Promise<void> => {
    while (!stopped) {
      try {
        let version = await listAndFire();

        while (!stopped) {
          const authorization = await deps.authHeader(controller.signal);
          controller.signal.throwIfAborted();
          const stream = await deps.http.stream(
            deps.listUrl({
              watch: 'true',
              resourceVersion: version ?? '',
              allowWatchBookmarks: 'true',
            }),
            {
              headers: { Authorization: authorization },
              signal: controller.signal,
            },
          );
          // 410 Gone means the version expired: the client must discard the
          // watch, re-LIST, and restart from the new version.
          if (stream.status === 410) {
            await resyncWait();
            break;
          }
          if (!stream.ok || stream.body === null) {
            askedWaitMs = retryAfterMs(stream.headers);
            await backOff();
            break;
          }

          let resync = false;
          let sawEvent = false;
          const openedAt = deps.runtime.hrtime();
          for await (const line of readJsonLines(stream.body, controller.signal)) {
            sawEvent = true;
            const event = line as WatchEvent;
            const eventVersion = event.object?.metadata?.resourceVersion;
            if (eventVersion !== undefined) {
              version = eventVersion;
            }
            if (event.type === 'BOOKMARK') {
              // Carries no object change — it exists purely to advance the
              // version so a later reconnect does not start from an expired one.
              continue;
            }
            if (event.type === 'ERROR') {
              resync = true;
              break;
            }
            version = await listAndFire();
          }
          if (stopped) return;
          if (resync) {
            await resyncWait();
            break;
          }
          if (!sawEvent) {
            // The stream closed without delivering anything — an idle timeout,
            // or a server refusing the watch with a 200. Reconnecting straight
            // away turns that into a request flood, so the same backoff the
            // error path uses applies here too.
            await backOff();
          } else {
            backoffMs = INITIAL_BACKOFF_MS;
            expired = false;
            if (deps.runtime.hrtime() - openedAt < 1000) await sleep(INITIAL_BACKOFF_MS);
          }
          // Otherwise the stream ended after real events — reconnect from the
          // version we last saw rather than tearing down to a fresh LIST.
        }
      } catch {
        if (stopped) {
          return;
        }
        await backOff();
      }
    }
  };

  void loop();

  return Promise.resolve(() => {
    stopped = true;
    controller.abort();
  });
}
