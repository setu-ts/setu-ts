/** WebSocket client implementing the server heartbeat and room-rejoin contract. */

import { RealtimeDisconnectedError } from '../errors.ts';
import { createDefaultClientTiming } from '../http/timing.ts';
import type { IClientTiming } from '../http/contracts.ts';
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

/** Creates and immediately connects a portable WebSocket realtime client. */
export function createRealtimeClient<TIncoming = unknown, TOutgoing = unknown>(
  options: RealtimeClientOptions<TIncoming>,
): IRealtimeClient<TOutgoing> {
  return new RealtimeClient(options, options.timing ?? createDefaultClientTiming());
}

/** Internal implementation retained behind the public interface. */
class RealtimeClient<TIncoming, TOutgoing> implements IRealtimeClient<TOutgoing> {
  readonly #options: RealtimeClientOptions<TIncoming>;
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
    validateReconnect(options.reconnect);
    this.#options = options;
    this.#timing = timing;
    this.#factory = options.webSocket ?? defaultWebSocket;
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
    if (this.#socket?.readyState !== OPEN) throw new Error('Realtime client is not connected.');
    this.#socket.send(typeof message === 'string' ? message : JSON.stringify(message));
  }

  emit(event: string, data?: unknown): void {
    this.#requests.emit(event, data);
  }

  request(event: string, data?: unknown, options?: RealtimeRequestOptions): Promise<unknown> {
    return this.#requests.request(event, data, options);
  }

  on(event: string, handler: (data: unknown) => void): () => void {
    return this.#requests.on(event, handler);
  }

  close(code?: number, reason?: string): void {
    if (this.#closed) return;
    this.#closed = true;
    // Every request in flight is answered now rather than at its deadline: no
    // reply can arrive once this client stops listening.
    this.#requests.disconnect();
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
      throw new RealtimeDisconnectedError('Realtime client is not connected.');
    }
    this.#socket.send(text);
  }

  #connect(): void {
    if (this.#closed) return;
    this.#setState('connecting');
    let socket: IWebSocketTransport;
    try {
      socket = this.#factory(this.#url());
    } catch (error: unknown) {
      this.#options.onError?.(error);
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
    socket.onerror = () => this.#options.onError?.(new Error('Realtime WebSocket error.'));
    socket.onclose = () => {
      if (!this.#isCurrentSocket(socket)) return;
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
      try {
        // Remove each entry as it is taken, while keeping the queue active during Blob reads.
        while (frames.length > 0) {
          if (!this.#isCurrentSocket(socket)) return;
          const frame = frames.shift()!;
          try {
            const delivery = this.#deliverFrame(socket, frame);
            if (delivery !== undefined) await delivery;
          } catch (error: unknown) {
            this.#reportFrameError(error);
          }
        }
      } finally {
        queuedFrames = undefined;
      }
    };
    socket.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (!this.#isCurrentSocket(socket)) return;
      if (queuedFrames !== undefined) {
        queuedFrames.push(data);
      } else if (data instanceof Blob && this.#options.onBinary !== undefined) {
        queuedFrames = [data];
        void drain(queuedFrames);
      } else {
        void this.#deliverFrame(socket, data);
      }
    };
  }

  #deliverFrame(socket: IWebSocketTransport, data: unknown): void | Promise<void> {
    if (typeof data === 'string') {
      this.#deliverText(socket, data);
      return;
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
    onBinary: (data: ArrayBuffer) => void,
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

  #deliverBinary(bytes: ArrayBuffer, onBinary: (data: ArrayBuffer) => void): void {
    try {
      onBinary(bytes);
    } catch (error: unknown) {
      this.#reportFrameError(error);
    }
  }

  #reportFrameError(error: unknown): void {
    try {
      this.#options.onError?.(error);
    } catch {
      // An error handler must not interrupt delivery or be called again for its own failure.
    }
  }

  #deliverText(socket: IWebSocketTransport, text: string): void {
    const heartbeat = this.#options.heartbeatPayload ?? DEFAULT_HEARTBEAT_PAYLOAD;
    if (text === heartbeat) {
      if (socket.readyState === OPEN) {
        try {
          socket.send(heartbeat);
        } catch (error: unknown) {
          this.#reportFrameError(error);
        }
      }
      return;
    }
    // Protocol frames first — but only while the protocol has something to
    // read for: a request in flight, a listener subscribed, or once any id
    // was minted at all, so a late reply for a minted id is still recognised
    // (and dropped) with nothing in flight. Otherwise no frame can be one of
    // ours, and the application's own `parse` sees the raw text with no
    // protocol read of it behind its back.
    let protocolParsed: unknown;
    let sawProtocolParse = false;
    if (this.#requests.hasInterest()) {
      const accepted = this.#requests.accept(text);
      if (accepted.handled) return;
      sawProtocolParse = 'parsed' in accepted;
      if (sawProtocolParse) protocolParsed = accepted.parsed;
    }
    try {
      // A caller-supplied parser still sees the raw text, exactly as before the
      // protocol existed; without one, the value the protocol already read is
      // reused rather than parsed twice.
      let data: TIncoming;
      if (this.#options.parse !== undefined) {
        data = this.#options.parse(text);
      } else {
        const parsed: unknown = sawProtocolParse ? protocolParsed : JSON.parse(text);
        data = parsed as TIncoming;
      }
      this.#options.onMessage({ data });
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
    const delay = Math.min(
      (this.#options.reconnect?.delayMs ?? DEFAULT_RECONNECT_DELAY_MS) * 2 ** (this.#attempts - 1),
      this.#options.reconnect?.maxDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS,
    );
    this.#setState('connecting');
    try {
      await this.#timing.sleep(delay, this.#controller.signal);
    } catch {
      return;
    }
    this.#connect();
  }

  #url(): string {
    const url = new URL(this.#options.url);
    if (this.#options.room !== undefined) {
      url.searchParams.set(this.#options.roomParameter ?? 'room', this.#options.room);
    }
    return url.toString();
  }

  #setState(state: RealtimeClientState): void {
    if (this.#state === state) return;
    this.#state = state;
    this.#options.onStateChange?.(state);
  }
}

function defaultWebSocket(url: string): IWebSocketTransport {
  return new WebSocket(url);
}

function canReconnect(attempts: number, options: RealtimeReconnectOptions | undefined): boolean {
  return options?.maxAttempts === undefined || attempts < options.maxAttempts;
}

function validateReconnect(options: RealtimeReconnectOptions | undefined): void {
  if (
    options?.maxAttempts !== undefined &&
    (!Number.isInteger(options.maxAttempts) || options.maxAttempts < 0)
  ) {
    throw new Error('reconnect.maxAttempts must be a non-negative integer.');
  }
  if (!isNonNegativeFinite(options?.delayMs)) {
    throw new Error('reconnect.delayMs must be a finite non-negative number.');
  }
  if (!isNonNegativeFinite(options?.maxDelayMs)) {
    throw new Error('reconnect.maxDelayMs must be a finite non-negative number.');
  }
}

/** Rejects timer values that native platforms would coerce into a hot loop. */
function isNonNegativeFinite(value: number | undefined): boolean {
  return value === undefined || (Number.isFinite(value) && value >= 0);
}
