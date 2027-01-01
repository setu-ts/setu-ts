import { httpStatusHintOf } from '@setu-ts/common';
/** Behavior tests for the WebSocket realtime client. */

import { describe, expect, it, vi } from 'vitest';
import type { IClientTiming } from '../../src/http/contracts.ts';
import { createRealtimeClient } from '../../src/realtime/realtime-client.ts';
import { RealtimeDisconnectedError } from '../../src/errors.ts';
import type { IWebSocketTransport } from '../../src/realtime/websocket-contracts.ts';

const immediateTiming: IClientTiming = { now: () => 0, sleep: () => Promise.resolve() };

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

class FakeSocket implements IWebSocketTransport {
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readonly sent: string[] = [];

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.({} as CloseEvent);
  }

  /** Fires the close event the SERVER sent, with its code. */
  serverCloses(code?: number): void {
    this.readyState = 3;
    this.onclose?.({ code } as CloseEvent);
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
  }

  receive(data: unknown): void {
    this.onmessage?.(new MessageEvent('message', { data }));
  }
}

describe('createRealtimeClient', () => {
  it('filters and replies to the server heartbeat without dispatching it', () => {
    const socket = new FakeSocket();
    const received: unknown[] = [];
    createRealtimeClient({
      url: 'wss://example.test/events',
      webSocket: () => socket,
      onMessage: (message) => received.push(message.data),
    });
    socket.open();

    socket.receive('ping');
    socket.receive('{"score":2}');

    expect(socket.sent).toEqual(['ping']);
    expect(received).toEqual([{ score: 2 }]);
  });

  it('reports a failed heartbeat reply through onError and keeps delivering', () => {
    const socket = new FakeSocket();
    const failure = new Error('heartbeat send failed');
    socket.send = () => {
      throw failure;
    };
    const received: unknown[] = [];
    createRealtimeClient({
      url: 'wss://example.test/events',
      webSocket: () => socket,
      onMessage: (message) => received.push(message.data),
      onError: (error) => received.push(error),
    });
    socket.open();

    expect(() => socket.receive('ping')).not.toThrow();
    socket.receive('{"score":3}');

    expect(received).toEqual([failure, { score: 3 }]);
  });

  it('rejoins the configured room after an unrequested close', async () => {
    const urls: string[] = [];
    const sockets: FakeSocket[] = [];
    createRealtimeClient({
      url: 'wss://example.test/live?tab=scoreboard',
      room: 'game-7',
      timing: immediateTiming,
      reconnect: { maxAttempts: 1, delayMs: 0 },
      webSocket: (url) => {
        urls.push(url);
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onMessage: () => {},
    });
    sockets[0]?.open();
    sockets[0]?.close();
    await Promise.resolve();
    await Promise.resolve();

    expect(urls).toHaveLength(2);
    expect(new URL(urls[1]!).searchParams.get('room')).toBe('game-7');
    expect(new URL(urls[1]!).searchParams.get('tab')).toBe('scoreboard');
  });

  it('enforces reconnect bounds across sockets that opened before closing', async () => {
    const sockets: FakeSocket[] = [];
    const client = createRealtimeClient({
      url: 'wss://example.test/live',
      timing: immediateTiming,
      reconnect: { maxAttempts: 1, delayMs: 0 },
      webSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onMessage: () => {},
    });

    sockets[0]?.open();
    sockets[0]?.close();
    await Promise.resolve();
    await Promise.resolve();
    sockets[1]?.open();
    sockets[1]?.close();
    await Promise.resolve();

    expect(sockets).toHaveLength(2);
    expect(client.state).toBe('closed');
  });

  it.each([1_000, 60])(
    'keeps reconnecting after stable opens with a %i ms ceiling',
    async (ceiling) => {
      const random = vi.spyOn(Math, 'random').mockReturnValue(1);
      try {
        let now = 0;
        const delays: number[] = [];
        const sockets: FakeSocket[] = [];
        const client = createRealtimeClient({
          url: 'wss://example.test/live',
          timing: {
            now: () => now,
            sleep: (delay) => {
              delays.push(delay);
              return Promise.resolve();
            },
          },
          reconnect: { maxAttempts: 3, delayMs: 100, maxDelayMs: ceiling },
          webSocket: () => {
            const socket = new FakeSocket();
            sockets.push(socket);
            return socket;
          },
          onMessage: () => {},
        });
        try {
          for (let index = 0; index < 5; index++) {
            sockets[index]?.open();
            now += 5_000;
            sockets[index]?.close();
            await Promise.resolve();
          }
          expect(sockets).toHaveLength(6);
          expect(delays).toEqual(Array<number>(5).fill(Math.min(100, ceiling)));
        } finally {
          client.close();
        }
      } finally {
        random.mockRestore();
      }
    },
  );

  it('sets binaryType on every injected transport that exposes it', async () => {
    const first = Object.assign(new FakeSocket(), { binaryType: 'blob' });
    const second = Object.assign(new FakeSocket(), { binaryType: 'blob' });
    const withoutBinaryType = new FakeSocket();
    const sockets = [first, second, withoutBinaryType];
    const client = createRealtimeClient({
      url: 'wss://example.test/live',
      timing: immediateTiming,
      webSocket: () => sockets.shift()!,
      onMessage: () => {},
    });
    try {
      expect(first.binaryType).toBe('arraybuffer');
      first.close();
      await Promise.resolve();
      expect(second.binaryType).toBe('arraybuffer');
      second.close();
      await Promise.resolve();
      expect(sockets).toHaveLength(0);
      expect('binaryType' in withoutBinaryType).toBe(false);
    } finally {
      client.close();
    }
  });

  it('keeps a getter-only binaryType transport open and delivers Blob frames', async () => {
    class GetterOnlySocket extends FakeSocket {
      get binaryType(): string {
        return 'blob';
      }
    }
    const sockets: GetterOnlySocket[] = [];
    const received: number[][] = [];
    const errors: unknown[] = [];
    const client = createRealtimeClient({
      url: 'wss://example.test/live',
      timing: immediateTiming,
      reconnect: { maxAttempts: 1 },
      webSocket: () => {
        const socket = new GetterOnlySocket();
        sockets.push(socket);
        return socket;
      },
      onMessage: () => {},
      onBinary: (data) => received.push([...new Uint8Array(data)]),
      onError: (error) => errors.push(error),
    });
    try {
      const socket = sockets[0]!;
      socket.open();
      socket.receive(new Blob([Uint8Array.of(1, 2)]));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(client.state).toBe('open');
      expect(sockets).toHaveLength(1);
      expect(received).toEqual([[1, 2]]);
      expect(errors).toEqual([]);
    } finally {
      client.close();
    }
  });

  it('queues frames behind a Blob read and resumes synchronous delivery when drained', async () => {
    const socket = new FakeSocket();
    const received: unknown[] = [];
    const read = Promise.withResolvers<ArrayBuffer>();
    const blob = new Blob();
    blob.arrayBuffer = () => read.promise;
    createRealtimeClient({
      url: 'wss://example.test/live',
      webSocket: () => socket,
      parse: (data) => data,
      onMessage: (message) => received.push(message.data),
      onBinary: (data: ArrayBuffer) => received.push([...new Uint8Array(data)]),
    });
    socket.receive(blob);
    socket.receive('first');
    socket.receive(new Uint8Array([2]).buffer);
    socket.receive('last');
    expect(received).toEqual([]);
    read.resolve(new Uint8Array([1]).buffer);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(received).toEqual([[1], 'first', [2], 'last']);
    socket.receive('now');
    expect(received.at(-1)).toBe('now');
  });

  it('releases delivered Blobs while the queue is still draining', async () => {
    const { setFlagsFromString } = await import('node:v8');
    const { runInNewContext } = await import('node:vm');
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;

    class DeferredBlob extends Blob {
      readonly started = Promise.withResolvers<void>();
      readonly read = Promise.withResolvers<ArrayBuffer>();

      override arrayBuffer(): Promise<ArrayBuffer> {
        this.started.resolve();
        return this.read.promise;
      }
    }

    const socket = new FakeSocket();
    const received: number[] = [];
    const client = createRealtimeClient({
      url: 'wss://example.test/live',
      webSocket: () => socket,
      onMessage: () => {},
      onBinary: (data) => received.push(new Uint8Array(data)[0]!),
    });
    const refs: WeakRef<Blob>[] = [];
    const queueBlob = () => {
      const blob = new DeferredBlob();
      refs.push(new WeakRef(blob));
      socket.receive(blob);
      return { started: blob.started.promise, resolve: blob.read.resolve };
    };

    let pending = queueBlob();
    try {
      for (let index = 0; index < 19; index++) {
        const next = queueBlob();
        pending.resolve(Uint8Array.of(index).buffer);
        pending = next;
        await pending.started;
      }
      expect(received).toEqual(Array.from({ length: 19 }, (_, index) => index));
      // WeakRefs keep their targets alive until the current job ends.
      await new Promise((resolve) => setTimeout(resolve, 0));
      gc();
      const alive = refs
        .slice(0, -1)
        .flatMap((ref, index) => (ref.deref() === undefined ? [] : [index]));
      expect(alive).toEqual([]);
    } finally {
      client.close();
      pending.resolve(new ArrayBuffer(0));
    }
  });

  it('delivers ArrayBuffers and copies only the view bytes synchronously', () => {
    const socket = new FakeSocket();
    const received: ArrayBuffer[] = [];
    createRealtimeClient({
      url: 'wss://example.test/live',
      webSocket: () => socket,
      onMessage: () => {},
      onBinary: (data: ArrayBuffer) => received.push(data),
    });
    const bytes = new Uint8Array([0, 1, 2, 3]);
    const shared = new Uint8Array(new SharedArrayBuffer(4));
    shared.set(bytes);
    socket.receive(bytes.buffer);
    socket.receive(bytes.subarray(1, 3));
    socket.receive(shared.subarray(1, 3));
    expect(received[0]).toBe(bytes.buffer);
    expect(received[1]).not.toBe(bytes.buffer);
    expect(received[2]).toBeInstanceOf(ArrayBuffer);
    expect(received.slice(1).map((data) => [...new Uint8Array(data)])).toEqual([
      [1, 2],
      [1, 2],
    ]);
  });

  it.each([
    ['an ArrayBuffer', Uint8Array.of(1).buffer],
    ['a view', Uint8Array.of(1)],
  ])('reports a throwing onBinary for %s and still delivers subsequent text', (_kind, frame) => {
    const socket = new FakeSocket();
    const failure = new Error('bad binary frame');
    const received: unknown[] = [];
    createRealtimeClient({
      url: 'wss://example.test/live',
      webSocket: () => socket,
      onMessage: (message) => received.push(message.data),
      onBinary: () => {
        throw failure;
      },
      onError: (error) => received.push(error),
    });
    expect(() => socket.receive(frame)).not.toThrow();
    socket.receive('"next"');
    expect(received).toEqual([failure, 'next']);
  });

  it('reports a throwing Blob callback and drains the remaining frames in order', async () => {
    const socket = new FakeSocket();
    const failure = new Error('bad Blob frame');
    const received: unknown[] = [];
    const unhandled: unknown[] = [];
    const recordUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    const client = createRealtimeClient({
      url: 'wss://example.test/live',
      webSocket: () => socket,
      onMessage: (message) => received.push(message.data),
      onBinary: (data) => {
        if (data.byteLength === 1) throw failure;
        received.push([...new Uint8Array(data)]);
      },
      onError: (error) => received.push(error),
    });
    process.on('unhandledRejection', recordUnhandled);
    try {
      socket.receive(new Blob([Uint8Array.of(1)]));
      socket.receive('"next"');
      socket.receive(new Blob([Uint8Array.of(1, 2)]));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toEqual([]);
      expect(received).toEqual([failure, 'next', [1, 2]]);
    } finally {
      process.off('unhandledRejection', recordUnhandled);
      client.close();
    }
  });

  it('keeps draining after a queued heartbeat send and its error handler throw', async () => {
    const socket = new FakeSocket();
    const failure = new Error('heartbeat send failed');
    socket.send = () => {
      throw failure;
    };
    const received: unknown[] = [];
    const client = createRealtimeClient({
      url: 'wss://example.test/live',
      webSocket: () => socket,
      onMessage: (message) => received.push(message.data),
      onBinary: (data) => received.push([...new Uint8Array(data)]),
      onError: (error) => {
        received.push(error);
        throw new Error('error handler failed');
      },
    });
    try {
      socket.open();
      socket.receive(new Blob([Uint8Array.of(1)]));
      socket.receive('ping');
      socket.receive('"next"');
      await new Promise((resolve) => setTimeout(resolve, 0));
      // The heartbeat does not wait for the binary frame before it.
      expect(received).toEqual([failure, [1], 'next']);
    } finally {
      client.close();
    }
  });

  it.each(['client closes', 'socket changes'])(
    'drops a pending Blob and its queue when the %s',
    async (end) => {
      const first = new FakeSocket();
      const next = new FakeSocket();
      const read = Promise.withResolvers<ArrayBuffer>();
      const blob = new Blob();
      blob.arrayBuffer = () => read.promise;
      const received: unknown[] = [];
      const client = createRealtimeClient({
        url: 'wss://example.test/live',
        timing: immediateTiming,
        webSocket: () => (first.readyState === 3 ? next : first),
        parse: (data) => data,
        onMessage: (message) => received.push(message.data),
        onBinary: (data: ArrayBuffer) => received.push(data),
      });
      first.receive(blob);
      first.receive('stale');
      expect(received).toEqual([]);
      if (end === 'client closes') {
        client.close();
      } else {
        first.close();
        await Promise.resolve();
        next.receive('current');
        expect(received).toEqual(['current']);
      }
      read.resolve(new ArrayBuffer(1));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(received).toEqual(end === 'client closes' ? [] : ['current']);
      client.close();
    },
  );

  it('reports a failed Blob read and continues draining the queue', async () => {
    const socket = new FakeSocket();
    const received: unknown[] = [];
    const error = new Error('Blob read failed');
    const blob = new Blob();
    blob.arrayBuffer = () => Promise.reject(error);
    createRealtimeClient({
      url: 'wss://example.test/live',
      webSocket: () => socket,
      onMessage: (message) => received.push(message.data),
      onBinary: (data: ArrayBuffer) => received.push(data),
      onError: (failure) => received.push(failure),
    });
    socket.receive(blob);
    socket.receive(new Blob([new Uint8Array([2])]));
    socket.receive('1');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(received).toEqual([error, new Uint8Array([2]).buffer, 1]);
  });

  it('reports each unhandled binary frame once and rejects unsupported frame types', () => {
    const socket = new FakeSocket();
    const errors: unknown[] = [];
    createRealtimeClient({
      url: 'wss://example.test/live',
      webSocket: () => socket,
      onMessage: () => {},
      onError: (error) => errors.push(error),
    });
    for (const data of [new ArrayBuffer(1), new Uint8Array(1), new Blob()]) {
      socket.receive(data);
    }
    socket.receive(null);
    const noHandler = new Error(
      'Realtime client received a binary frame and no onBinary handler is set.',
    );
    expect(errors).toEqual([
      noHandler,
      noHandler,
      noHandler,
      new Error('Realtime client received an unsupported frame type.'),
    ]);
  });

  it('serializes object messages and rejects sends before open', () => {
    const socket = new FakeSocket();
    const client = createRealtimeClient<{ readonly ignored: boolean }, { readonly id: number }>({
      url: 'wss://example.test/live',
      webSocket: () => socket,
      onMessage: () => {},
    });

    expect(() => client.send({ id: 1 })).toThrow('not connected');
    socket.open();
    client.send({ id: 1 });
    expect(socket.sent).toEqual(['{"id":1}']);

    const stringSocket = new FakeSocket();
    const stringClient = createRealtimeClient<unknown, string>({
      url: 'wss://example.test/live',
      webSocket: () => stringSocket,
      onMessage: () => {},
    });
    stringSocket.open();
    stringClient.send('{"id":2}');
    expect(stringSocket.sent).toEqual(['{"id":2}']);
  });

  it('does not reconnect after an explicit close', async () => {
    let calls = 0;
    const socket = new FakeSocket();
    const client = createRealtimeClient({
      url: 'wss://example.test/live',
      timing: immediateTiming,
      webSocket: () => {
        calls++;
        return socket;
      },
      onMessage: () => {},
    });
    socket.open();
    client.close();
    await Promise.resolve();

    expect(calls).toBe(1);
    expect(client.state).toBe('closed');
  });

  it('reports malformed messages and socket errors without dispatching them', () => {
    const socket = new FakeSocket();
    const errors: unknown[] = [];
    const received: unknown[] = [];
    createRealtimeClient({
      url: 'wss://example.test/live',
      webSocket: () => socket,
      onMessage: (message) => received.push(message.data),
      onError: (error) => errors.push(error),
    });
    socket.open();
    socket.receive('not-json');
    socket.onerror?.(new Event('error'));

    expect(received).toEqual([]);
    expect(errors).toHaveLength(2);
  });

  it('uses custom parsing and reconnects after a factory failure', async () => {
    const errors: unknown[] = [];
    let calls = 0;
    const client = createRealtimeClient<number>({
      url: 'wss://example.test/live',
      timing: immediateTiming,
      reconnect: { maxAttempts: 1, delayMs: 0 },
      webSocket: () => {
        calls++;
        if (calls === 1) throw new Error('unavailable');
        const socket = new FakeSocket();
        queueMicrotask(() => socket.open());
        return socket;
      },
      parse: (data) => Number(data),
      onMessage: () => {},
      onError: (error) => errors.push(error),
    });

    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(calls).toBe(2);
    expect(errors).toHaveLength(1);
    expect(client.state).toBe('open');
    client.close();

    const socket = new FakeSocket();
    const parsed: number[] = [];
    createRealtimeClient<number>({
      url: 'wss://example.test/live',
      webSocket: () => socket,
      parse: (data) => Number(data),
      onMessage: (message) => parsed.push(message.data),
    });
    socket.open();
    socket.receive('42');
    expect(parsed).toEqual([42]);
  });

  it('validates reconnect policies and closes after the final close', async () => {
    for (const reconnect of [
      { maxAttempts: -1 },
      { maxAttempts: 0.5 },
      { delayMs: -1 },
      { maxDelayMs: -1 },
      { delayMs: Number.NaN },
      { delayMs: Infinity },
      { maxDelayMs: -Infinity },
    ]) {
      expect(() =>
        createRealtimeClient({
          url: 'wss://example.test/live',
          reconnect,
          onMessage: () => {},
        }),
      ).toThrow();
    }

    const socket = new FakeSocket();
    const client = createRealtimeClient({
      url: 'wss://example.test/live',
      timing: immediateTiming,
      reconnect: { maxAttempts: 0 },
      webSocket: () => socket,
      onMessage: () => {},
    });
    socket.open();
    socket.close();
    await Promise.resolve();

    expect(client.state).toBe('closed');
  });

  it('does not open when its external signal was already aborted', () => {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    const client = createRealtimeClient({
      url: 'wss://example.test/live',
      signal: controller.signal,
      webSocket: () => {
        calls++;
        return new FakeSocket();
      },
      onMessage: () => {},
    });

    expect(calls).toBe(0);
    expect(client.state).toBe('closed');
  });

  it('uses the global WebSocket fallback', () => {
    const originalWebSocket = globalThis.WebSocket;
    const socket = new FakeSocket();
    function WebSocketStub(_url: string): IWebSocketTransport {
      return socket;
    }
    globalThis.WebSocket = WebSocketStub as unknown as typeof WebSocket;
    try {
      const client = createRealtimeClient({
        url: 'wss://example.test/live',
        onMessage: () => {},
      });
      socket.open();
      expect(client.state).toBe('open');
      client.close();
      client.close();
    } finally {
      globalThis.WebSocket = originalWebSocket;
    }
  });

  it('cancels a pending reconnect delay when the client is closed', async () => {
    let sleepSignal: AbortSignal | undefined;
    let sleepRejected = false;
    const timing: IClientTiming = {
      now: () => 0,
      sleep: (_ms: number, signal?: AbortSignal) => {
        sleepSignal = signal;
        return new Promise<void>((_resolve, reject) => {
          if (signal?.aborted) {
            sleepRejected = true;
            reject(new Error('aborted'));
            return;
          }
          signal?.addEventListener(
            'abort',
            () => {
              sleepRejected = true;
              reject(new Error('aborted'));
            },
            { once: true },
          );
        });
      },
    };
    const socket = new FakeSocket();
    const client = createRealtimeClient({
      url: 'wss://example.test/events',
      timing,
      webSocket: () => socket,
      onMessage: () => {},
    });
    socket.open();
    socket.close();
    await new Promise((resolve) => setTimeout(resolve, 0));

    // close() must stop the armed backoff, not merely skip the reconnect once
    // the timer eventually fires.
    expect(sleepSignal).toBeDefined();
    client.close();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(sleepRejected).toBe(true);
  });
});

it('awaits WebSocket parsing and continues after a message callback rejects', async () => {
  const socket = new FakeSocket();
  const seen: string[] = [];
  const reported: unknown[] = [];
  let parsed!: (value: string) => void;
  let complete!: () => void;
  const delivered = new Promise<void>((resolve) => {
    complete = resolve;
  });
  const client = createRealtimeClient({
    url: 'wss://example.test/live',
    webSocket: () => socket,
    parse: (text) =>
      text === 'first'
        ? new Promise<string>((resolve) => {
            parsed = resolve;
          })
        : text.toUpperCase(),
    onMessage: ({ data }) => {
      seen.push(data);
      if (data === 'FIRST') return Promise.reject(new Error('message handler failed'));
      complete();
      return undefined;
    },
    onError: (error) => {
      reported.push(error);
      return Promise.reject(new Error('error handler failed'));
    },
  });
  try {
    socket.open();
    socket.receive('first');
    socket.receive('second');
    expect(seen).toEqual([]);
    parsed('FIRST');
    await delivered;
    expect(seen).toEqual(['FIRST', 'SECOND']);
    expect(reported).toEqual([new Error('message handler failed')]);
    expect(client.state).toBe('open');
  } finally {
    client.close();
  }
});

it('requires valid close arguments before closing the socket', () => {
  const socket = new FakeSocket();
  const client = createRealtimeClient({
    url: 'wss://example.test/live',
    webSocket: () => socket,
    onMessage: () => {},
  });
  socket.open();
  expect(() => client.close(1001)).toThrow(/close\.code/);
  expect(() => client.close(1000, 'x'.repeat(124))).toThrow(/close\.reason/);
  expect(client.state).toBe('open');
  client.close(1000, '');
  expect(client.state).toBe('closed');
});

it('calls WebSocket callbacks on the supplied options', () => {
  const socket = new FakeSocket();
  const calls = new Set<string>();
  class Options {
    readonly url = 'wss://example.test/socket';
    readonly #calls = calls;
    webSocket(): IWebSocketTransport {
      this.#calls.add('webSocket');
      return socket;
    }
    parse(data: string): string {
      this.#calls.add('parse');
      return data;
    }
    onMessage(): void {
      this.#calls.add('onMessage');
    }
    onBinary(): void {
      this.#calls.add('onBinary');
    }
    onError(): void {
      this.#calls.add('onError');
    }
    onStateChange(): void {
      this.#calls.add('onStateChange');
    }
  }
  const client = createRealtimeClient(new Options());
  try {
    socket.open();
    socket.receive('text');
    socket.receive(new ArrayBuffer(1));
    socket.onerror?.(new Event('error'));
    expect(calls).toEqual(
      new Set(['webSocket', 'parse', 'onMessage', 'onBinary', 'onError', 'onStateChange']),
    );
  } finally {
    client.close();
  }
});

it('answers a reply and a heartbeat while an earlier message is still being parsed', async () => {
  const socket = new FakeSocket();
  const seen: unknown[] = [];
  const parsed = Promise.withResolvers<string>();
  const client = createRealtimeClient<string>({
    url: 'wss://example.test/live',
    webSocket: () => socket,
    parse: (text) => (text === 'slow' ? parsed.promise : text),
    onMessage: ({ data }) => seen.push(data),
  });
  try {
    client.on('push', (data) => seen.push(data));
    socket.open();
    const reply = client.request('save');
    const { id } = JSON.parse(socket.sent[0]!) as { id: string };
    socket.receive('slow');
    socket.receive('{"event":"push","data":"pushed"}');
    socket.receive('{"id":"r2","data":"before the request"}');
    socket.receive('ping');
    socket.receive(JSON.stringify({ id, data: 'saved' }));
    await expect(reply).resolves.toBe('saved');
    const later = client.request('later');
    expect(socket.sent).toContain('ping');
    expect(seen).toEqual([]);
    parsed.resolve('read');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(seen).toEqual(['read', 'pushed', '{"id":"r2","data":"before the request"}']);
    socket.receive('{"id":"r2","data":"after the request"}');
    await expect(later).resolves.toBe('after the request');
  } finally {
    client.close();
  }
});

it('opens the first socket synchronously for a string url, as before', () => {
  let sockets = 0;
  const client = createRealtimeClient({
    url: 'wss://example.test/live',
    webSocket: () => {
      sockets++;
      return new FakeSocket();
    },
    onMessage: () => {},
  });
  try {
    expect(sockets).toBe(1);
  } finally {
    client.close();
  }
});

it('resolves a url function before every connection and applies the room', async () => {
  const urls: string[] = [];
  const sockets: FakeSocket[] = [];
  let asks = 0;
  const client = createRealtimeClient({
    url: () => {
      asks++;
      return asks === 1 ? 'wss://example.test/first' : Promise.resolve('wss://example.test/second');
    },
    room: 'game-7',
    timing: immediateTiming,
    reconnect: { maxAttempts: 1, delayMs: 0 },
    webSocket: (url) => {
      urls.push(url);
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    onMessage: () => {},
  });
  try {
    // The first socket waits for the function's answer.
    expect(sockets).toHaveLength(0);
    await flush();
    expect(sockets).toHaveLength(1);
    sockets[0]?.open();
    sockets[0]?.serverCloses(1000);
    await flush();
    sockets[1]?.open();
    expect(asks).toBe(2);
    expect(urls).toEqual([
      'wss://example.test/first?room=game-7',
      'wss://example.test/second?room=game-7',
    ]);
    expect(client.state).toBe('open');
  } finally {
    client.close();
  }
});

it.each([
  {
    name: 'a throw',
    answer: (): string | Promise<string> => {
      throw new Error('discovery down');
    },
    failure: new Error('discovery down'),
  },
  {
    name: 'a rejection',
    answer: (): Promise<string> => Promise.reject(new Error('discovery down')),
    failure: new Error('discovery down'),
  },
  {
    name: 'an unacceptable address',
    answer: (): string => 'https://example.test/live',
    failure: new TypeError("sdk: 'url' must be an absolute ws: or wss: URL without credentials."),
  },
])(
  'fails the connection on %s from the url function, then reconnects',
  async ({ answer, failure }) => {
    const errors: unknown[] = [];
    const sockets: FakeSocket[] = [];
    let asks = 0;
    const client = createRealtimeClient({
      url: () => {
        asks++;
        return asks === 1 ? answer() : 'wss://example.test/live';
      },
      timing: immediateTiming,
      reconnect: { maxAttempts: 1, delayMs: 0 },
      webSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onMessage: () => {},
      onError: (error) => errors.push(error),
    });
    try {
      await flush();
      expect(asks).toBe(2);
      expect(sockets).toHaveLength(1);
      expect(errors).toEqual([failure]);
      sockets[0]?.open();
      expect(client.state).toBe('open');
    } finally {
      client.close();
    }
  },
);

it('opens no socket when the client closes while the url function is pending', async () => {
  let sockets = 0;
  const answer = Promise.withResolvers<string>();
  const client = createRealtimeClient({
    url: () => answer.promise,
    webSocket: () => {
      sockets++;
      return new FakeSocket();
    },
    onMessage: () => {},
  });

  await flush();
  client.close();
  answer.resolve('wss://example.test/live');
  await flush();

  expect(sockets).toBe(0);
  expect(client.state).toBe('closed');
});

it('reports nothing when the url function fails after the client closed', async () => {
  const answer = Promise.withResolvers<string>();
  const errors: unknown[] = [];
  const client = createRealtimeClient({
    url: () => answer.promise,
    webSocket: () => new FakeSocket(),
    onMessage: () => {},
    onError: (error) => errors.push(error),
  });

  await flush();
  client.close();
  answer.reject(new Error('late'));
  await flush();

  expect(errors).toEqual([]);
});

it.each([1008, 4401])('stops for good when the server closes with %i after opening', (code) => {
  let sockets = 0;
  const socket = new FakeSocket();
  const errors: unknown[] = [];
  const states: string[] = [];
  const client = createRealtimeClient({
    url: 'wss://example.test/live',
    webSocket: () => {
      sockets++;
      return socket;
    },
    onMessage: () => {},
    onError: (error) => errors.push(error),
    onStateChange: (state) => states.push(state),
  });
  try {
    socket.open();
    socket.serverCloses(code);

    expect(errors).toEqual([new Error(`Realtime connection refused with close code ${code}.`)]);
    expect(states[states.length - 1]).toBe('closed');
    expect(client.state).toBe('closed');
    expect(sockets).toBe(1);
  } finally {
    client.close();
  }
});

it('stops for good when the refusal close arrives before the socket opens', () => {
  let sockets = 0;
  const socket = new FakeSocket();
  const errors: unknown[] = [];
  const states: string[] = [];
  const client = createRealtimeClient({
    url: 'wss://example.test/live',
    webSocket: () => {
      sockets++;
      return socket;
    },
    onMessage: () => {},
    onError: (error) => errors.push(error),
    onStateChange: (state) => states.push(state),
  });
  try {
    expect(client.state).toBe('connecting');
    socket.serverCloses(4401);

    expect(errors).toEqual([new Error('Realtime connection refused with close code 4401.')]);
    expect(states).not.toContain('open');
    expect(states[states.length - 1]).toBe('closed');
    expect(client.state).toBe('closed');
    expect(sockets).toBe(1);
  } finally {
    client.close();
  }
});

it('answers requests in flight when the server closes with a refusal code', async () => {
  const socket = new FakeSocket();
  const client = createRealtimeClient({
    url: 'wss://example.test/live',
    webSocket: () => socket,
    onMessage: () => {},
  });
  try {
    socket.open();
    const pending = client.request('save', { id: 1 });
    socket.serverCloses(1008);
    const error: unknown = await pending.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RealtimeDisconnectedError);
    expect(httpStatusHintOf(error)?.status).toBe(504);
    expect(client.state).toBe('closed');
  } finally {
    client.close();
  }
});

it.each([1000, 1006, 4400, 4402])(
  'reconnects after a close with code %i, as before',
  async (code) => {
    const sockets: FakeSocket[] = [];
    const errors: unknown[] = [];
    const client = createRealtimeClient({
      url: 'wss://example.test/live',
      timing: immediateTiming,
      reconnect: { maxAttempts: 1, delayMs: 0 },
      webSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onMessage: () => {},
      onError: (error) => errors.push(error),
    });
    try {
      sockets[0]?.open();
      sockets[0]?.serverCloses(code);
      await flush();

      expect(sockets).toHaveLength(2);
      expect(errors).toEqual([]);
      expect(client.state).toBe('connecting');
    } finally {
      client.close();
    }
  },
);

it('reconnects when a close event carries no readable code', async () => {
  const sockets: FakeSocket[] = [];
  const client = createRealtimeClient({
    url: 'wss://example.test/live',
    timing: immediateTiming,
    reconnect: { maxAttempts: 2, delayMs: 0 },
    webSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    onMessage: () => {},
  });
  try {
    sockets[0]?.serverCloses(undefined);
    await flush();
    expect(sockets).toHaveLength(2);

    // A code member whose getter throws is no more readable than an absent one.
    sockets[1]?.onclose?.({
      get code(): number {
        throw new Error('unreadable');
      },
    } as unknown as CloseEvent);
    await flush();
    expect(sockets).toHaveLength(3);
  } finally {
    client.close();
  }
});

it('jitters realtime reconnect delays after the cap, halving on random zero', async () => {
  const random = vi.spyOn(Math, 'random').mockReturnValue(0);
  try {
    const delays: number[] = [];
    const sockets: FakeSocket[] = [];
    const client = createRealtimeClient({
      url: 'wss://example.test/live',
      timing: {
        now: () => 0,
        sleep: (delay) => {
          delays.push(delay);
          return Promise.resolve();
        },
      },
      reconnect: { maxAttempts: 3, delayMs: 100, maxDelayMs: 250 },
      webSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onMessage: () => {},
    });
    try {
      for (let index = 0; index < 3; index++) {
        sockets[index]?.open();
        sockets[index]?.serverCloses(1000);
        await Promise.resolve();
        await Promise.resolve();
      }
      // The capped values 100, 200 and 250 halve; the doubling works on the
      // value without the random part, and the capped 250 is what halves last.
      expect(delays).toEqual([50, 100, 125]);
    } finally {
      client.close();
    }
  } finally {
    random.mockRestore();
  }
});

it('keeps a zero realtime reconnect delay at zero', async () => {
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.25);
  try {
    const delays: number[] = [];
    const sockets: FakeSocket[] = [];
    const client = createRealtimeClient({
      url: 'wss://example.test/live',
      timing: {
        now: () => 0,
        sleep: (delay) => {
          delays.push(delay);
          return Promise.resolve();
        },
      },
      reconnect: { maxAttempts: 1, delayMs: 0 },
      webSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onMessage: () => {},
    });
    try {
      sockets[0]?.open();
      sockets[0]?.serverCloses(1000);
      await Promise.resolve();
      await Promise.resolve();
      expect(delays).toEqual([0]);
    } finally {
      client.close();
    }
  } finally {
    random.mockRestore();
  }
});
