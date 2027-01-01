/**
 * Consul blocking-query watch loop.
 *
 * Both index hazards handled here are documented upstream requirements, not
 * defensive extras: an index that moves backwards after a server restart makes
 * the client miss updates for an unbounded time if it is not reset to zero,
 * and an index of `0` causes a busy loop against older Consul versions — a
 * request flood no test would ever surface.
 *
 * Consul also asks clients to limit the loop itself: an answer that comes at
 * once although nothing changed, for example from a proxy that drops the index
 * header, would otherwise be asked for again without a pause.
 *
 * @module
 */
import type { IRuntimeServices, ServiceInstance, Unsubscribe } from '@setu-ts/common';
import type { IDiscoveryHttp } from '../interfaces/index.ts';

/** Initial reconnect delay after a failed request. */
const INITIAL_BACKOFF_MS = 250;
/** Ceiling the reconnect delay doubles up to. */
const MAX_BACKOFF_MS = 5_000;
/** An answer sooner than this did not block, so the next request may have to wait. */
const QUICK_ANSWER_MS = 1_000;
/** Changes in a row that may follow each other without a pause. */
const CHANGES_WITHOUT_PAUSE = 5;

/** Everything the loop needs, all injectable. */
export interface ConsulWatchDeps {
  /** The service being watched, for nothing but readability in errors. */
  readonly serviceName: string;
  /** Called with the full instance list after every completed response. */
  readonly listener: (instances: readonly ServiceInstance[]) => void;
  /** The HTTP seam. */
  readonly http: IDiscoveryHttp;
  /** Supplies timers for the backoff sleep. */
  readonly runtime: IRuntimeServices;
  /** Builds the blocking-query URL for an index. */
  readonly url: (index: number) => string;
  /** Headers every request carries. */
  readonly headers: Record<string, string>;
  /** Maps a parsed body onto instances. */
  readonly map: (body: unknown) => readonly ServiceInstance[];
}

/**
 * Starts a blocking-query loop and returns its unsubscribe.
 *
 * @param deps - Injected collaborators
 * @returns Unsubscribe, which aborts the in-flight request and ends the loop
 * @since 0.2.0
 */
export function watchConsulService(deps: ConsulWatchDeps): Promise<Unsubscribe> {
  const controller = new AbortController();
  let stopped = false;
  let index = 0;
  let backoffMs = INITIAL_BACKOFF_MS;
  /** Quick answers in a row that each carried a new index. */
  let quickChanges = 0;

  // The listener is removed when the timer wins, not just when abort fires.
  // Without that, a watch retrying against a failing agent adds one permanent
  // listener per retry to a signal that lives as long as the watch does.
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

  const backOff = async (): Promise<void> => {
    const ms = backoffMs;
    backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
    await sleep(ms);
  };

  const loop = async (): Promise<void> => {
    while (!stopped) {
      try {
        const startedAt = deps.runtime.hrtime();
        const response = await deps.http.request(deps.url(index), {
          headers: deps.headers,
          signal: controller.signal,
        });
        if (stopped) {
          return;
        }
        if (!response.ok) {
          throw new Error(
            `Consul blocking query for '${deps.serviceName}' returned HTTP ${response.status}`,
          );
        }
        const quick = deps.runtime.hrtime() - startedAt < QUICK_ANSWER_MS;
        const next = nextIndex(index, response.headers.get('X-Consul-Index'));
        const advanced = next > index;
        index = next;
        deps.listener(deps.map(JSON.parse(response.text)));
        if (quick && !advanced) {
          await backOff();
          continue;
        }
        backoffMs = INITIAL_BACKOFF_MS;
        quickChanges = quick ? quickChanges + 1 : 0;
        if (quickChanges >= CHANGES_WITHOUT_PAUSE) await sleep(INITIAL_BACKOFF_MS);
      } catch {
        if (stopped) {
          return;
        }
        await backOff();
      }
    }
  };

  // Deliberately not awaited: the loop runs for the lifetime of the watch, so
  // awaiting it here would never return an unsubscribe.
  void loop();

  return Promise.resolve(() => {
    stopped = true;
    controller.abort();
  });
}

/**
 * Applies Consul's two documented index rules.
 *
 * @param current - The index the last request used
 * @param header - The `X-Consul-Index` response header, if present
 * @returns The index the next request should use
 * @since 0.2.0
 */
export function nextIndex(current: number, header: string | null): number {
  const parsed = header === null ? Number.NaN : Number.parseInt(header, 10);
  if (!Number.isFinite(parsed)) {
    return current;
  }
  // An index below 1 is invalid and busy-loops older servers.
  if (parsed <= 0) {
    return 1;
  }
  // A backwards index means the server restarted; resuming from it would miss
  // every update until the new server caught up past the old value.
  if (parsed < current) {
    return 0;
  }
  return parsed;
}
