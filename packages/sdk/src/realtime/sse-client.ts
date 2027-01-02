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
import { markFetchFailure } from '../http/transport-status.ts';
import { HttpClientError } from '../errors.ts';
import { jitteredReconnectDelay } from './reconnect-jitter.ts';
import { MAX_EVENT_CHARS, OVERSIZED, SseFrameParser } from './sse-frame-parser.ts';
import type { ParsedSseFrame } from './sse-frame-parser.ts';
import type {
  ISseClient,
  RawSseEvent,
  SseClientOptions,
  SseClientState,
  SseEvent,
  SseEventMap,
} from './sse-contracts.ts';
import { STABLE_CONNECTION_MS } from './websocket-contracts.ts';

const DEFAULT_RECONNECT_DELAY_MS = 1_000;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 30_000;
/** The lowest server `retry:` hint honored: a smaller hint is raised to this. */
const MIN_SERVER_RETRY_MS = 100;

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
      K in 'parse' | 'onError' | 'onStateChange' | 'reconnect' | 'fetch'
    ]: SseClientOptions<TEvents>[K];
  } & {
    /**
     * The headers snapshot read at creation, or the caller's function —
     * called before every request and read through `readHeaders` there.
     */
    readonly headers: Headers | (() => HeadersInit | Promise<HeadersInit>) | undefined;
  };
  readonly #timing: IClientTiming;
  readonly #controller = new AbortController();
  #state: SseClientState = 'connecting';
  #lastEventId: string | undefined;
  #serverRetryMs: number | undefined;
  #openedAt: number | undefined;
  /** Whether the failure just reported was a refusal the stream cannot survive. */
  #refused = false;

  constructor(options: SseClientOptions<TEvents>, timing: IClientTiming) {
    options = checks.required.object('options', options);
    this.#options = {
      url: endpoint('url', options.url, ['http:', 'https:'], globalThis.location?.href).address,
      reconnect: reconnectOptions(options.reconnect),
      parse: checks.func('parse', options.parse)?.bind(options),
      onError: checks.func('onError', options.onError)?.bind(options),
      onStateChange: checks.func('onStateChange', options.onStateChange)?.bind(options),
      headers:
        typeof options.headers === 'function'
          ? options.headers.bind(options)
          : readHeaders(options.headers),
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
      this.#refused = false;
      let failed = false;
      let failure: unknown;
      try {
        await this.#consume();
      } catch (error: unknown) {
        if (this.#isClosed()) return;
        failed = true;
        failure = error;
      }

      const stable =
        this.#openedAt !== undefined && this.#timing.now() - this.#openedAt >= STABLE_CONNECTION_MS;
      if (stable) attempts = 0;
      if (stable || !failed) {
        // A server retry hint is honored no lower than 100 ms and can exceed
        // native timer bounds; the application's own delay is used as given.
        // The configured ceiling applies to both.
        const hint = this.#serverRetryMs;
        const capped = hint === undefined ? baseDelay : Math.max(hint, MIN_SERVER_RETRY_MS);
        delay = Math.min(capped, maxDelay);
      }
      if (failed) this.#reportError(failure);

      if (this.#refused || this.#isClosed() || !this.#canReconnect(attempts)) {
        this.close();
        return;
      }
      attempts++;
      this.#setState('connecting');
      try {
        await this.#timing.sleep(jitteredReconnectDelay(delay), this.#controller.signal);
      } catch {
        return;
      }
      delay = Math.min(delay * 2, maxDelay);
    }
  }

  async #consume(): Promise<void> {
    const source = this.#options.headers;
    // The static snapshot needs no await: the first request starts exactly as
    // synchronously as before the function form existed.
    const headers = new Headers(
      typeof source === 'function' ? await this.#headersFrom(source) : source,
    );
    // The caller may have closed the client while the headers were pending;
    // nothing is sent then.
    if (this.#isClosed()) return;
    if (this.#lastEventId !== undefined && this.#lastEventId !== '') {
      headers.set('Last-Event-ID', this.#lastEventId);
    }
    const signal = this.#controller.signal;
    let response: Response;
    try {
      response = await (this.#options.fetch ?? defaultFetch)(this.#options.url, {
        headers,
        signal,
      });
    } catch (error) {
      markFetchFailure(error, signal);
      throw error;
    }
    const status = response.status;
    if (isRefusedStatus(status)) {
      // A refusal repeats identically, so the client stops for good instead
      // of reconnecting.
      cancelBody(response);
      this.#refused = true;
      throw new HttpClientError(
        `SSE request refused with HTTP ${status}.`,
        status,
        response.headers,
        undefined,
      );
    }
    if (!response.ok) {
      cancelBody(response);
      throw new Error(`SSE request failed with HTTP ${status}.`);
    }
    const contentType = response.headers.get('content-type');
    if (!isEventStream(contentType)) {
      cancelBody(response);
      this.#refused = true;
      const reported = (contentType ?? '').slice(0, 100);
      throw new Error(`SSE answer is not an event stream (content type '${reported}').`);
    }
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
        const result = await reader.read().catch((error: unknown) => {
          markFetchFailure(error, signal);
          throw error;
        });
        if (result.done) break;
        for (const frame of parser.push(decoder.decode(result.value, { stream: true }))) {
          await this.#deliver(frame);
        }
      }
      for (const frame of parser.push(decoder.decode())) await this.#deliver(frame);
    } finally {
      this.#controller.signal.removeEventListener('abort', cancelReader);
      // A stream that ended already ignores this; one left early is closed
      // before the next connection opens.
      cancelReader();
      reader.releaseLock();
    }
  }

  /**
   * Reads the caller's headers function answer through `readHeaders`. A
   * throw, a rejection or an unreadable answer propagates: the request counts
   * as a failed connection.
   */
  async #headersFrom(
    source: () => HeadersInit | Promise<HeadersInit>,
  ): Promise<Headers | undefined> {
    return readHeaders(await source());
  }

  async #deliver(frame: ParsedSseFrame | typeof OVERSIZED): Promise<void> {
    if (this.#isClosed()) return;
    if (frame === OVERSIZED) {
      this.#reportError(oversizeEventError());
      return;
    }
    if (frame.retry !== undefined) this.#serverRetryMs = frame.retry;
    if (frame.id !== undefined) this.#lastEventId = frame.id;
    if (frame.data === undefined) return;
    const raw: RawSseEvent = {
      event: frame.event ?? 'message',
      data: frame.data,
      ...(frame.id === undefined ? {} : { id: frame.id }),
    };
    let parsed: TEvents[keyof TEvents];
    try {
      parsed =
        this.#options.parse === undefined
          ? (JSON.parse(raw.data) as TEvents[keyof TEvents])
          : await this.#options.parse(raw);
    } catch (error: unknown) {
      // An unreadable event is reported and skipped: the connection goes on
      // with the next event from the id above. The caller may have closed the
      // client while `parse` was pending; nothing is reported then.
      if (this.#isClosed()) return;
      this.#reportError(error);
      return;
    }
    // The caller may have closed the client while `parse` was pending.
    if (this.#isClosed()) return;
    const event: SseEvent<keyof TEvents & string, TEvents[keyof TEvents]> = {
      event: raw.event as keyof TEvents & string,
      data: parsed,
      ...(raw.id === undefined ? {} : { id: raw.id }),
    };
    // A failure here still ends this connection: it is reported and the
    // client reconnects from the id above, with the usual delay and limit.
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

/** Whether a status refuses the stream for good: 204, or any 4xx but 408 and 429. */
function isRefusedStatus(status: number): boolean {
  return status === 204 || (status >= 400 && status <= 499 && status !== 408 && status !== 429);
}

/** Whether a content type is an event stream, ignoring parameters and case. */
function isEventStream(contentType: string | null): boolean {
  if (contentType === null) return false;
  const mediaType = (contentType.split(';', 1)[0] ?? '').trim().toLowerCase();
  return mediaType === 'text/event-stream';
}

/** Cancels a refused answer's body so the connection is not left open. */
function cancelBody(response: Response): void {
  // Not awaited: a body that never settles its cancel must not hold the report.
  void response.body?.cancel().catch(() => {});
}

/** The error reported for an event past the size cap, skipped whole. */
function oversizeEventError(): Error {
  return new Error(`SSE event is larger than ${MAX_EVENT_CHARS} characters and was skipped.`);
}
