/** WebSocket client implementing the server heartbeat and room-rejoin contract. */

import { callbackAnswers, observeCallback } from '@setu-ts/common/checks';
import { checks, endpoint, reconnectOptions, requestChecks } from '../http/client-checks.ts';
import { RealtimeDisconnectedError } from '../errors.ts';
import { createDefaultClientTiming } from '../http/timing.ts';
import { markFetchFailure, markTransportError } from '../http/transport-status.ts';
import type { IClientTiming } from '../http/contracts.ts';
import { jitteredReconnectDelay } from './reconnect-jitter.ts';
import { RealtimeRequests } from './realtime-requests.ts';
import { STABLE_CONNECTION_MS } from './websocket-contracts.ts';
import type {
  IRealtimeClient,
  IWebSocketTransport,
  RealtimeClientOptions,
  RealtimeClientState,
  RealtimeReconnectOptions,
  RealtimeRequestOptions,
  WebSocketFactory,
} from './websocket-contracts.ts';

const OPEN = 1;
const DEFAULT_HEARTBEAT_PAYLOAD = 'ping';
const DEFAULT_RECONNECT_DELAY_MS = 1_000;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 30_000;

/**
 * The close codes a server refuses the connection with — a policy violation
 * (1008) and expired credentials (4401). Either stops the client for good
 * instead of reconnecting.
 */
const REFUSED_CLOSE_CODE_POLICY = 1008;
const REFUSED_CLOSE_CODE_CREDENTIALS = 4401;

/** Creates and immediately connects a portable WebSocket realtime client. */
export function createRealtimeClient<TIncoming = unknown, TOutgoing = unknown>(
  options: RealtimeClientOptions<TIncoming>,
): IRealtimeClient<TOutgoing> {
  return new RealtimeClient(options, options?.timing ?? createDefaultClientTiming());
}

/** Internal implementation retained behind the public interface. */
class RealtimeClient<TIncoming, TOutgoing> implements IRealtimeClient<TOutgoing> {
  readonly #options: Pick<RealtimeClientOptions<TIncoming>, 'url' | 'onMessage'> & {
    [
      K in
        | 'parse'
        | 'onError'
        | 'onStateChange'
        | 'reconnect'
        | 'room'
        | 'roomParameter'
        | 'heartbeatPayload'
        | 'onBinary'
    ]: RealtimeClientOptions<TIncoming>[K];
  };
  readonly #parseAnswers = callbackAnswers('sdk', 'parse');
  readonly #timing: IClientTiming;
  readonly #factory: WebSocketFactory;
  readonly #controller = new AbortController();
  /** Correlation ids, deadlines and server pushes — see `realtime-requests.ts`. */
  readonly #requests: RealtimeRequests;
  #socket: IWebSocketTransport | undefined;
  #state: RealtimeClientState = 'connecting';
  #closed = false;
  #attempts = 0;

  constructor(options: RealtimeClientOptions<TIncoming>, timing: IClientTiming) {
    options = checks.required.object('options', options);
    this.#options = {
      url:
        typeof options.url === 'function'
          ? options.url.bind(options)
          : endpoint('url', options.url, ['ws:', 'wss:']).url.href,
      reconnect: reconnectOptions(options.reconnect),
      parse: checks.func('parse', options.parse)?.bind(options),
      onError: checks.func('onError', options.onError)?.bind(options),
      onStateChange: checks.func('onStateChange', options.onStateChange)?.bind(options),
      room: checks.text('room', options.room),
      roomParameter: checks.text('roomParameter', options.roomParameter),
      heartbeatPayload: checks.text('heartbeatPayload', options.heartbeatPayload),
      onMessage: checks.required.func('onMessage', options.onMessage).bind(options),
      onBinary: checks.func('onBinary', options.onBinary)?.bind(options),
    };
    this.#timing = timing;
    this.#factory = checks.func('webSocket', options.webSocket)?.bind(options) ?? defaultWebSocket;
    this.#requests = new RealtimeRequests(
      timing,
      (text) => this.#sendText(text),
      (error) => this.#reportFrameError(error),
    );
    if (options.signal?.aborted) {
      this.#closed = true;
      this.#controller.abort();
      this.#setState('closed');
      return;
    }
    options.signal?.addEventListener('abort', () => this.close(), { once: true });
    this.#connect();
  }

  get state(): RealtimeClientState {
    return this.#state;
  }

  send(message: TOutgoing): void {
    if (this.#socket?.readyState !== OPEN) {
      const error = new Error('Realtime client is not connected.');
      throw this.#closed ? error : markTransportError(error, 503);
    }
    this.#socket.send(typeof message === 'string' ? message : JSON.stringify(message));
  }

  emit(event: string, data?: unknown): void {
    this.#requests.emit(event, data);
  }

  request(event: string, data?: unknown, options?: RealtimeRequestOptions): Promise<unknown> {
    return this.#requests.request(event, data, options);
  }

  on(event: string, handler: (data: unknown) => unknown | Promise<unknown>): () => void {
    return this.#requests.on(event, handler);
  }

  close(code?: number, reason?: string): void {
    if (this.#closed) return;
    code = requestChecks.number('close.code', code, { min: 1000, max: 4999, integer: true });
    if (code !== undefined && code !== 1000 && code < 3000) {
      throw new RangeError('close.code must be 1000 or a whole number from 3000 to 4999.');
    }
    if (
      reason !== undefined &&
      (typeof reason !== 'string' || new TextEncoder().encode(reason).length > 123)
    ) {
      throw new TypeError('close.reason must be a string of at most 123 UTF-8 bytes.');
    }
    this.#closed = true;
    // Every request in flight is answered now rather than at its deadline: no
    // reply can arrive once this client stops listening.
    this.#requests.disconnect(true);
    // Aborting disarms a reconnect delay already sleeping. Without this the
    // timer stays pending for up to `maxDelayMs`, holding the process open
    // long after the caller closed the client.
    this.#controller.abort();
    this.#setState('closed');
    this.#socket?.close(code, reason);
  }

  /**
   * Writes one text frame for the request protocol.
   *
   * @param text - The serialized frame
   * @throws {RealtimeDisconnectedError} If the socket is not open
   */
  #sendText(text: string): void {
    if (this.#closed || this.#socket?.readyState !== OPEN) {
      const error = new RealtimeDisconnectedError('Realtime client is not connected.');
      throw this.#closed ? error : markTransportError(error, 503);
    }
    this.#socket.send(text);
  }

  #connect(): void {
    if (this.#closed) return;
    this.#setState('connecting');
    const url = this.#options.url;
    if (typeof url === 'function') {
      // The address is resolved per connection; a throw, a rejection or an
      // unacceptable answer is a failed connection like a factory failure.
      void this.#connectTo(url);
      return;
    }
    this.#openSocket(this.#urlOf(url));
  }

  /** Resolves one connection's address from the caller's function, then opens. */
  async #connectTo(resolve: () => string | Promise<string>): Promise<void> {
    let address: string;
    try {
      address = await resolve();
    } catch (error: unknown) {
      if (this.#closed) return;
      this.#reportFrameError(error);
      void this.#scheduleReconnect();
      return;
    }
    // The caller may have closed the client while the address was pending;
    // no socket is opened then.
    if (this.#closed) return;
    let url: URL;
    try {
      url = endpoint('url', address, ['ws:', 'wss:']).url;
    } catch (error: unknown) {
      this.#reportFrameError(error);
      void this.#scheduleReconnect();
      return;
    }
    this.#openSocket(this.#urlOf(url.href));
  }

  #openSocket(url: string): void {
    let socket: IWebSocketTransport;
    try {
      socket = this.#factory(url);
    } catch (error: unknown) {
      markFetchFailure(error, this.#controller.signal);
      this.#reportFrameError(error);
      void this.#scheduleReconnect();
      return;
    }
    try {
      if ('binaryType' in socket) socket.binaryType = 'arraybuffer';
    } catch {
      // Read-only transports can still deliver Blob frames.
    }
    this.#socket = socket;
    let openedAt: number | undefined;
    socket.onopen = () => {
      if (!this.#isCurrentSocket(socket)) return;
      openedAt = this.#timing.now();
      this.#setState('open');
    };
    this.#listenForMessages(socket);
    socket.onerror = () =>
      this.#reportFrameError(
        markTransportError(
          new Error('Realtime WebSocket error.'),
          openedAt === undefined ? 503 : 504,
        ),
      );
    socket.onclose = (event: CloseEvent) => {
      if (!this.#isCurrentSocket(socket)) return;
      const code = closeCodeOf(event);
      if (code === REFUSED_CLOSE_CODE_POLICY || code === REFUSED_CLOSE_CODE_CREDENTIALS) {
        // A refusal repeats identically, so the client stops for good instead
        // of reconnecting.
        this.#reportFrameError(new Error(`Realtime connection refused with close code ${code}.`));
        this.#requests.disconnect();
        this.close();
        return;
      }
      if (openedAt !== undefined && this.#timing.now() - openedAt >= STABLE_CONNECTION_MS) {
        this.#attempts = 0;
      }
      // Answers every request in flight before the reconnect delay: no reply to
      // them can arrive on the next connection.
      this.#requests.disconnect();
      void this.#scheduleReconnect();
    };
  }

  #isCurrentSocket(socket: IWebSocketTransport): boolean {
    return !this.#closed && socket === this.#socket;
  }

  #listenForMessages(socket: IWebSocketTransport): void {
    let queuedFrames: unknown[] | undefined;
    const drain = async (frames: unknown[]): Promise<void> => {
      let waited = false;
      try {
        // Remove each entry as it is taken, while keeping the queue active during Blob reads.
        while (frames.length > 0) {
          if (!this.#isCurrentSocket(socket)) return;
          const frame = frames.shift()!;
          try {
            const delivery = this.#deliverFrame(socket, frame, waited);
            if (delivery !== undefined) await delivery;
          } catch (error: unknown) {
            this.#reportFrameError(error);
          }
          waited = true;
        }
      } finally {
        queuedFrames = undefined;
      }
    };
    socket.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (!this.#isCurrentSocket(socket)) return;
      if (queuedFrames !== undefined) {
        // A heartbeat and a reply have a deadline, so neither waits for the
        // application's own reading of an earlier frame.
        if (typeof data === 'string' && this.#answersAtOnce(socket, data)) return;
        queuedFrames.push(data);
      } else if (
        (data instanceof Blob && this.#options.onBinary !== undefined) ||
        (typeof data === 'string' && this.#options.parse !== undefined)
      ) {
        queuedFrames = [data];
        void drain(queuedFrames);
      } else {
        void this.#deliverFrame(socket, data, false);
      }
    };
  }

  #deliverFrame(socket: IWebSocketTransport, data: unknown, waited: boolean): void | Promise<void> {
    if (typeof data === 'string') {
      return this.#deliverText(socket, data, waited);
    }
    if (!(data instanceof ArrayBuffer || ArrayBuffer.isView(data) || data instanceof Blob)) {
      this.#reportFrameError(new Error('Realtime client received an unsupported frame type.'));
      return;
    }
    const onBinary = this.#options.onBinary;
    if (onBinary === undefined) {
      this.#reportFrameError(
        new Error('Realtime client received a binary frame and no onBinary handler is set.'),
      );
      return;
    }
    if (data instanceof Blob) return this.#deliverBlob(socket, data, onBinary);
    if (data instanceof ArrayBuffer) {
      this.#deliverBinary(data, onBinary);
      return;
    }
    const bytes = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    // A view can also be backed by shared memory. Keep the callback's ArrayBuffer contract.
    this.#deliverBinary(
      bytes instanceof ArrayBuffer ? bytes : new Uint8Array(bytes).slice().buffer,
      onBinary,
    );
  }

  async #deliverBlob(
    socket: IWebSocketTransport,
    blob: Blob,
    onBinary: (data: ArrayBuffer) => unknown | Promise<unknown>,
  ): Promise<void> {
    let bytes: ArrayBuffer;
    try {
      bytes = await blob.arrayBuffer();
    } catch (error: unknown) {
      if (this.#isCurrentSocket(socket)) this.#reportFrameError(error);
      return;
    }
    if (this.#isCurrentSocket(socket)) this.#deliverBinary(bytes, onBinary);
  }

  #deliverBinary(
    bytes: ArrayBuffer,
    onBinary: (data: ArrayBuffer) => unknown | Promise<unknown>,
  ): void {
    observeCallback(
      () => onBinary(bytes),
      (error) => this.#reportFrameError(error),
    );
  }

  #reportFrameError(error: unknown): void {
    // An error handler must not interrupt delivery or be called for its own failure.
    observeCallback(
      () => this.#options.onError?.(error),
      () => {},
    );
  }

  /** Answers a server heartbeat. Whether the frame was one. */
  #echoesHeartbeat(socket: IWebSocketTransport, text: string): boolean {
    const heartbeat = this.#options.heartbeatPayload ?? DEFAULT_HEARTBEAT_PAYLOAD;
    if (text !== heartbeat) return false;
    if (socket.readyState === OPEN) {
      try {
        socket.send(heartbeat);
      } catch (error: unknown) {
        this.#reportFrameError(error);
      }
    }
    return true;
  }

  #answersAtOnce(socket: IWebSocketTransport, text: string): boolean {
    return (
      this.#echoesHeartbeat(socket, text) ||
      (this.#requests.hasInterest() && this.#requests.accept(text, 'replies').handled)
    );
  }

  #deliverText(socket: IWebSocketTransport, text: string, waited: boolean): void | Promise<void> {
    if (this.#echoesHeartbeat(socket, text)) return;
    // Protocol frames first — but only while the protocol has something to
    // read for: a request in flight, a listener subscribed, or once any id
    // was minted at all, so a late reply for a minted id is still recognised
    // (and dropped) with nothing in flight. Otherwise no frame can be one of
    // ours, and the application's own `parse` sees the raw text with no
    // protocol read of it behind its back.
    let protocolParsed: unknown;
    let sawProtocolParse = false;
    if (this.#requests.hasInterest()) {
      const accepted = this.#requests.accept(text, waited ? 'pushes' : undefined);
      if (accepted.handled) return;
      sawProtocolParse = 'parsed' in accepted;
      if (sawProtocolParse) protocolParsed = accepted.parsed;
    }
    try {
      // A caller-supplied parser still sees the raw text, exactly as before the
      // protocol existed; without one, the value the protocol already read is
      // reused rather than parsed twice.
      const deliver = (data: TIncoming): void => {
        if (this.#isCurrentSocket(socket)) {
          observeCallback(
            () => this.#options.onMessage({ data }),
            (error) => this.#reportFrameError(error),
          );
        }
      };
      if (this.#options.parse !== undefined) {
        const answer = this.#options.parse(text);
        if (typeof (answer as { then?: unknown } | null | undefined)?.then === 'function') {
          return Promise.resolve(answer).then(
            (data) => deliver(this.#parseAnswers.sync(data)),
            (error: unknown) => this.#reportFrameError(error),
          );
        }
        deliver(this.#parseAnswers.sync(answer as TIncoming));
      } else {
        const parsed: unknown = sawProtocolParse ? protocolParsed : JSON.parse(text);
        deliver(parsed as TIncoming);
      }
    } catch (error: unknown) {
      this.#reportFrameError(error);
    }
  }

  async #scheduleReconnect(): Promise<void> {
    if (this.#closed || !canReconnect(this.#attempts, this.#options.reconnect)) {
      this.close();
      return;
    }
    this.#attempts++;
    const baseDelay = this.#options.reconnect?.delayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    const maxDelay = this.#options.reconnect?.maxDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS;
    const delay = baseDelay === 0 ? 0 : Math.min(baseDelay * 2 ** (this.#attempts - 1), maxDelay);
    this.#setState('connecting');
    try {
      await this.#timing.sleep(jitteredReconnectDelay(delay), this.#controller.signal);
    } catch {
      return;
    }
    this.#connect();
  }

  /** Applies the room to one connection's checked address. */
  #urlOf(address: string): string {
    const url = new URL(address);
    if (this.#options.room !== undefined) {
      url.searchParams.set(this.#options.roomParameter ?? 'room', this.#options.room);
    }
    return url.toString();
  }

  #setState(state: RealtimeClientState): void {
    if (this.#state === state) return;
    this.#state = state;
    observeCallback(
      () => this.#options.onStateChange?.(state),
      (error) => this.#reportFrameError(error),
    );
  }
}

function defaultWebSocket(url: string): IWebSocketTransport {
  return new WebSocket(url);
}

function canReconnect(attempts: number, options: RealtimeReconnectOptions | undefined): boolean {
  return options?.maxAttempts === undefined || attempts < options.maxAttempts;
}

/**
 * Reads a close frame's code. A close event without a readable code — absent,
 * not a number, or a getter that throws — reads as `undefined` and reconnects
 * like any other code.
 */
function closeCodeOf(event: CloseEvent): number | undefined {
  try {
    const { code } = event as { code?: unknown };
    return typeof code === 'number' ? code : undefined;
  } catch {
    return undefined;
  }
}
