/** Fetch-based SSE client with resume and reconnect support. */

import { observeCallback } from '@setu-ts/common/checks';
import {
  checks,
  endpoint,
  reconnectOptions,
  readHeaders,
  suppliedFetch,
} from '../http/client-checks.ts';
import type { IClientTiming } from '../http/contracts.ts';
import { createDefaultClientTiming } from '../http/timing.ts';
import type {
  ISseClient,
  RawSseEvent,
  SseClientOptions,
  SseClientState,
  SseEvent,
  SseEventMap,
} from './sse-contracts.ts';
import { SseFrameParser } from './sse-frame-parser.ts';
import { STABLE_CONNECTION_MS } from './websocket-contracts.ts';

const DEFAULT_RECONNECT_DELAY_MS = 1_000;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 30_000;

/** Creates and starts a portable SSE client. */
export function createSseClient<TEvents extends SseEventMap>(
  options: SseClientOptions<TEvents>,
): ISseClient {
  return new SseClient(options, options?.timing ?? createDefaultClientTiming());
}

/** Internal implementation retained behind the public interface. */
class SseClient<TEvents extends SseEventMap> implements ISseClient {
  readonly #options: Pick<SseClientOptions<TEvents>, 'url' | 'onEvent'> & {
    [
      K in 'parse' | 'onError' | 'onStateChange' | 'reconnect' | 'headers' | 'fetch'
    ]: SseClientOptions<TEvents>[K];
  };
  readonly #timing: IClientTiming;
  readonly #controller = new AbortController();
  #state: SseClientState = 'connecting';
  #lastEventId: string | undefined;
  #serverRetryMs: number | undefined;
  #openedAt: number | undefined;

  constructor(options: SseClientOptions<TEvents>, timing: IClientTiming) {
    options = checks.required.object('options', options);
    this.#options = {
      url: endpoint('url', options.url, ['http:', 'https:'], globalThis.location?.href).address,
      reconnect: reconnectOptions(options.reconnect),
      parse: checks.func('parse', options.parse)?.bind(options),
      onError: checks.func('onError', options.onError)?.bind(options),
      onStateChange: checks.func('onStateChange', options.onStateChange)?.bind(options),
      headers: readHeaders(options.headers),
      fetch: suppliedFetch(options.fetch),
      onEvent: checks.required.func('onEvent', options.onEvent).bind(options),
    };
    this.#timing = timing;
    if (options.signal?.aborted) {
      this.#setState('closed');
      return;
    }
    options.signal?.addEventListener('abort', () => this.close(), { once: true });
    void this.#run();
  }

  get state(): SseClientState {
    return this.#state;
  }

  close(): void {
    if (this.#state === 'closed') return;
    this.#controller.abort();
    this.#setState('closed');
  }

  async #run(): Promise<void> {
    const baseDelay = this.#options.reconnect?.delayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    const maxDelay = this.#options.reconnect?.maxDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS;
    let attempts = 0;
    let delay = baseDelay;
    while (!this.#isClosed()) {
      this.#openedAt = undefined;
      let failed = false;
      let failure: unknown;
      try {
        await this.#consume();
      } catch (error: unknown) {
        if (this.#isClosed() || isAbortError(error)) return;
        failed = true;
        failure = error;
      }

      const stable =
        this.#openedAt !== undefined && this.#timing.now() - this.#openedAt >= STABLE_CONNECTION_MS;
      if (stable) attempts = 0;
      if (stable || !failed) {
        // A server retry hint can exceed native timer bounds. Apply the configured ceiling.
        delay = Math.min(this.#serverRetryMs ?? baseDelay, maxDelay);
      }
      if (failed) this.#reportError(failure);

      if (this.#isClosed() || !this.#canReconnect(attempts)) {
        this.close();
        return;
      }
      attempts++;
      this.#setState('connecting');
      try {
        await this.#timing.sleep(delay, this.#controller.signal);
      } catch {
        return;
      }
      delay = Math.min(delay * 2, maxDelay);
    }
  }

  async #consume(): Promise<void> {
    const headers = new Headers(this.#options.headers);
    if (this.#lastEventId !== undefined && this.#lastEventId !== '') {
      headers.set('Last-Event-ID', this.#lastEventId);
    }
    const response = await (this.#options.fetch ?? defaultFetch)(this.#options.url, {
      headers,
      signal: this.#controller.signal,
    });
    if (!response.ok) throw new Error(`SSE request failed with HTTP ${response.status}.`);
    if (response.body === null) throw new Error('SSE response did not include a stream body.');

    if (this.#isClosed()) {
      // `fetch` is an injectable seam; one that ignores `init.signal` resolves
      // after close() and would otherwise reopen a closed client and loop.
      await response.body.cancel().catch(() => {});
      return;
    }
    this.#openedAt = this.#timing.now();
    this.#setState('open');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseFrameParser();
    const cancelReader = (): void => {
      // Node's undici reader rejects cancellation after its fetch signal has
      // already aborted. The stream is intentionally being torn down, so the
      // cancellation promise must not become an unhandled rejection.
      void reader.cancel().catch(() => {});
    };
    this.#controller.signal.addEventListener('abort', cancelReader, { once: true });
    try {
      while (!this.#isClosed()) {
        const result = await reader.read();
        if (result.done) break;
        for (const frame of parser.push(decoder.decode(result.value, { stream: true }))) {
          await this.#deliver(frame);
        }
      }
      for (const frame of parser.push(decoder.decode())) await this.#deliver(frame);
    } finally {
      this.#controller.signal.removeEventListener('abort', cancelReader);
      if (this.#isClosed()) await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  async #deliver(frame: {
    readonly id?: string;
    readonly event?: string;
    readonly data?: string;
    readonly retry?: number;
  }): Promise<void> {
    if (this.#isClosed()) return;
    if (frame.retry !== undefined) this.#serverRetryMs = frame.retry;
    if (frame.id !== undefined) this.#lastEventId = frame.id;
    if (frame.data === undefined) return;
    const raw: RawSseEvent = {
      event: frame.event ?? 'message',
      data: frame.data,
      ...(frame.id === undefined ? {} : { id: frame.id }),
    };
    // A failure of either callback ends this connection: it is reported and the
    // client reconnects from the id above, with the usual delay and limit.
    const parsed =
      this.#options.parse === undefined
        ? (JSON.parse(raw.data) as TEvents[keyof TEvents])
        : await this.#options.parse(raw);
    // The caller may have closed the client while `parse` was pending.
    if (this.#isClosed()) return;
    const event: SseEvent<keyof TEvents & string, TEvents[keyof TEvents]> = {
      event: raw.event as keyof TEvents & string,
      data: parsed,
      ...(raw.id === undefined ? {} : { id: raw.id }),
    };
    await this.#options.onEvent(event);
  }

  #canReconnect(attempts: number): boolean {
    const maximum = this.#options.reconnect?.maxAttempts;
    return maximum === undefined || attempts < maximum;
  }

  #isClosed(): boolean {
    return this.#state === 'closed';
  }

  #setState(next: SseClientState): void {
    if (this.#state === next) return;
    this.#state = next;
    observeCallback(
      () => this.#options.onStateChange?.(next),
      (error) => this.#reportError(error),
    );
  }

  #reportError(error: unknown): void {
    observeCallback(
      () => this.#options.onError?.(error),
      () => {},
    );
  }
}

/** Resolves global fetch at call time with its global receiver intact. */
function defaultFetch(input: RequestInfo, init?: RequestInit): Promise<Response> {
  return globalThis.fetch(input, init);
}

/** Checks the structural shape of a caller-initiated abort. */
function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError'
  );
}
