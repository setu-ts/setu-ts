import { httpStatusHintOf } from '@setu-ts/common';
/**
 * The realtime client's request/acknowledgement correlation.
 *
 * The correlator is tested directly for the rules that are hard to see through a
 * socket — concurrent ids, deadlines, disconnect rejection, push listeners — and
 * through `createRealtimeClient` for the wiring, so the client's `emit`,
 * `request` and `on` are the ones a caller actually gets.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest';
import type { IClientTiming } from '../../src/http/contracts.ts';
import {
  RealtimeAckError,
  RealtimeAckTimeoutError,
  RealtimeDisconnectedError,
} from '../../src/errors.ts';
import { createRealtimeClient } from '../../src/realtime/realtime-client.ts';
import {
  DEFAULT_REALTIME_ACK_TIMEOUT_MS,
  RealtimeRequests,
} from '../../src/realtime/realtime-requests.ts';
import type { IWebSocketTransport } from '../../src/realtime/websocket-contracts.ts';

const MAX_TIMER_MS = 2_147_483_647;

interface SleepCall {
  readonly ms: number;
  readonly signal: AbortSignal | undefined;
  resolve(): void;
}

/**
 * A timing fake whose sleeps are captured rather than scheduled, so a deadline
 * fires exactly when a test says so and no test waits on a clock.
 */
function createTiming(): { timing: IClientTiming; sleeps: SleepCall[] } {
  const sleeps: SleepCall[] = [];
  const timing: IClientTiming = {
    now: () => 0,
    sleep: (ms: number, signal?: AbortSignal): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        sleeps.push({ ms, signal, resolve });
        const abort = (): void => reject(new Error('aborted'));
        if (signal?.aborted) {
          abort();
          return;
        }
        signal?.addEventListener('abort', abort, { once: true });
      }),
  };
  return { timing, sleeps };
}

interface Harness {
  readonly requests: RealtimeRequests;
  readonly frames: string[];
  readonly errors: unknown[];
  readonly sleeps: SleepCall[];
}

/** Builds a correlator over a recording sender. */
function createHarness(sendFailure?: Error): Harness {
  const frames: string[] = [];
  const errors: unknown[] = [];
  const { timing, sleeps } = createTiming();
  const requests = new RealtimeRequests(
    timing,
    (text) => {
      if (sendFailure !== undefined) throw sendFailure;
      frames.push(text);
    },
    (error) => errors.push(error),
  );
  return { requests, frames, errors, sleeps };
}

/** Resolves once the rejection settles, asserting its class and message. */
async function rejection(promise: Promise<unknown>): Promise<Error> {
  const outcome = await promise.then(
    () => undefined,
    (error: unknown) => error,
  );
  if (!(outcome instanceof Error)) {
    throw new Error(`expected an Error rejection, got ${String(outcome)}`);
  }
  return outcome;
}

describe('RealtimeRequests.emit', () => {
  it('writes { event, data } with no id, so the server answers nothing', () => {
    const { requests, frames } = createHarness();

    requests.emit('chat.send', { text: 'hi' });
    requests.emit('room.cleared');

    expect(frames).toEqual([
      '{"event":"chat.send","data":{"text":"hi"}}',
      '{"event":"room.cleared"}',
    ]);
  });

  it('keeps a null payload, which is a value, and propagates a failed send', () => {
    const { requests, frames } = createHarness();
    requests.emit('x', null);
    expect(frames).toEqual(['{"event":"x","data":null}']);

    const failure = new RealtimeDisconnectedError('socket is not open');
    const broken = createHarness(failure);
    expect(() => broken.requests.emit('x')).toThrow(failure);
  });
});

describe('RealtimeRequests.request', () => {
  it('correlates concurrent requests by their generated id', async () => {
    const { requests, frames } = createHarness();

    const first = requests.request('a');
    const second = requests.request('b', { n: 2 });

    // Ids are prefixed (`r1`, `r2`, …) so an application message numbering its
    // own ids is unlikely to spell one of ours.
    expect(frames).toEqual(['{"event":"a","id":"r1"}', '{"event":"b","data":{"n":2},"id":"r2"}']);

    // Replies arrive out of order: each still settles its own request.
    expect(requests.accept('{"id":"r2","data":"second"}')).toEqual({ handled: true });
    expect(requests.accept('{"id":"r1","data":"first"}')).toEqual({ handled: true });
    await expect(second).resolves.toBe('second');
    await expect(first).resolves.toBe('first');
  });

  it('applies the default deadline when none is given', () => {
    const { requests, sleeps } = createHarness();

    const pending = requests.request('x');
    expect(sleeps.map((call) => call.ms)).toEqual([DEFAULT_REALTIME_ACK_TIMEOUT_MS]);
    expect(DEFAULT_REALTIME_ACK_TIMEOUT_MS).toBe(10_000);
    requests.disconnect();
    return expect(pending).rejects.toBeInstanceOf(RealtimeDisconnectedError);
  });

  it('rejects with RealtimeAckTimeoutError when the deadline elapses first', async () => {
    const { requests, frames, sleeps } = createHarness();

    const pending = requests.request('chat.send', undefined, { timeoutMs: 25 });
    sleeps[0]?.resolve();
    const error = await rejection(pending);

    expect(error).toBeInstanceOf(RealtimeAckTimeoutError);
    expect(httpStatusHintOf(error)?.status).toBe(504);
    expect(error.message).toBe("No acknowledgement for 'chat.send' arrived within 25 ms.");
    expect((error as RealtimeAckTimeoutError).event).toBe('chat.send');
    expect((error as RealtimeAckTimeoutError).timeoutMs).toBe(25);
    // The entry is gone, so the late reply is consumed as protocol traffic and
    // dropped — never handed back as an application message.
    expect(requests.accept('{"id":"r1","data":"late"}')).toEqual({ handled: true });
    expect(frames).toHaveLength(1);
  });

  it('rejects every pending request on disconnect and clears each deadline', async () => {
    const { requests, sleeps } = createHarness();

    const first = requests.request('a');
    const second = requests.request('b', undefined, { timeoutMs: 60 });

    requests.disconnect();

    await expect(first).rejects.toBeInstanceOf(RealtimeDisconnectedError);
    await expect(second).rejects.toBeInstanceOf(RealtimeDisconnectedError);
    // Each deadline's sleep was aborted, so no timer outlives its request.
    expect(sleeps.map((call) => call.signal?.aborted)).toEqual([true, true]);

    // A later reply for an abandoned id is dropped the same way.
    expect(requests.accept('{"id":"r1","data":1}')).toEqual({ handled: true });
  });

  it('rejects a request whose send fails and clears its deadline', async () => {
    const failure = new Error('not connected');
    const { requests, sleeps } = createHarness(failure);

    const pending = requests.request('x');

    await expect(pending).rejects.toBe(failure);
    expect(sleeps[0]?.signal?.aborted).toBe(true);
  });

  it('rejects with the status and title the server disclosed', async () => {
    const { requests } = createHarness();

    const pending = requests.request('room.get');
    requests.accept('{"id":"r1","error":{"status":404,"title":"Not Found"}}');
    const error = await rejection(pending);

    expect(error).toBeInstanceOf(RealtimeAckError);
    expect((error as RealtimeAckError).status).toBe(404);
    expect((error as RealtimeAckError).title).toBe('Not Found');
    expect(error.message).toBe('404 Not Found');
  });

  it('masks a malformed error reply as the server would have masked a fault', async () => {
    const { requests } = createHarness();

    const pending = requests.request('x');
    requests.accept('{"id":"r1","error":{"status":"404"}}');
    const error = await rejection(pending);

    expect(error).toBeInstanceOf(RealtimeAckError);
    expect((error as RealtimeAckError).status).toBe(500);
    expect((error as RealtimeAckError).title).toBe('Internal Server Error');
  });

  it('rejects with the serialization TypeError when the payload has no JSON form', async () => {
    const { requests } = createHarness();
    const cycle: { self?: unknown } = {};
    cycle.self = cycle;

    await expect(requests.request('x', 1n)).rejects.toBeInstanceOf(TypeError);
    await expect(requests.request('y', cycle)).rejects.toBeInstanceOf(TypeError);
  });

  it('answers an error reply naming no handler at once, not at the deadline', async () => {
    const { requests } = createHarness();

    const pending = requests.request('missing');
    requests.accept('{"id":"r1","error":{"status":404,"title":"Not Found"}}');
    const error = await rejection(pending);

    expect(error).toBeInstanceOf(RealtimeAckError);
    expect((error as RealtimeAckError).status).toBe(404);
  });

  it.each([0, -1, 1.5, Number.NaN, Infinity, MAX_TIMER_MS + 1])(
    'refuses timeoutMs %s before writing anything',
    async (timeoutMs) => {
      const { requests, frames, sleeps } = createHarness();

      await expect(requests.request('x', undefined, { timeoutMs })).rejects.toThrow(
        /request\.timeoutMs.*whole number/,
      );
      expect(frames).toEqual([]);
      expect(sleeps).toEqual([]);
    },
  );

  it('accepts the largest timer delay', async () => {
    const { requests, sleeps } = createHarness();

    const pending = requests.request('x', undefined, { timeoutMs: MAX_TIMER_MS });
    expect(sleeps[0]?.ms).toBe(MAX_TIMER_MS);
    requests.disconnect();
    await expect(pending).rejects.toBeInstanceOf(RealtimeDisconnectedError);
  });

  it('reports interest once any id was minted, so a late reply is still recognised', () => {
    const { requests } = createHarness();

    expect(requests.hasInterest()).toBe(false);

    const pending = requests.request('x');
    expect(requests.hasInterest()).toBe(true);
    // This test is about the interest flags, not the rejection; silence it.
    void pending.catch(() => {});
    requests.disconnect();
    // Nothing pending and nobody subscribed — but the client minted `r1`, so
    // a late reply for it must still be recognised (and dropped), never
    // delivered to the application.
    expect(requests.hasInterest()).toBe(true);

    const unsubscribe = requests.on('score', () => {});
    expect(requests.hasInterest()).toBe(true);
    unsubscribe();
    expect(requests.hasInterest()).toBe(true);
  });

  it('is a no-op when a disconnect has nothing in flight', () => {
    const { requests } = createHarness();

    expect(() => requests.disconnect()).not.toThrow();
  });
});

describe('RealtimeRequests.on', () => {
  it('delivers a push to every listener and reports a throwing one without stopping the rest', () => {
    const { requests, errors } = createHarness();
    const failure = new Error('listener failed');
    const received: unknown[] = [];
    requests.on('score', (data) => {
      received.push(data);
      throw failure;
    });
    requests.on('score', (data) => received.push(data));

    expect(requests.accept('{"event":"score","data":2}')).toEqual({ handled: true });
    expect(received).toEqual([2, 2]);
    expect(errors).toEqual([failure]);
  });

  it('unsubscribes once and lets the frame fall through afterwards', () => {
    const { requests } = createHarness();
    const received: unknown[] = [];
    const unsubscribe = requests.on('score', (data) => received.push(data));
    unsubscribe();
    // Calling it again is safe: the listener is gone and the entry was removed.
    unsubscribe();

    expect(received).toEqual([]);
    expect(requests.accept('{"event":"score","data":2}')).toEqual({
      handled: false,
      parsed: { event: 'score', data: 2 },
    });
  });

  it('keeps a later subscription when a stale unsubscribe runs after it', () => {
    const { requests } = createHarness();
    const received: unknown[] = [];
    const stale = requests.on('score', () => received.push('first'));
    stale();
    requests.on('score', (data) => received.push(data));

    // The stale unsubscribe must not remove the subscription made after it.
    stale();
    requests.accept('{"event":"score","data":3}');
    expect(received).toEqual([3]);
  });

  it('leaves an event nobody listens for to the application onMessage path', () => {
    const { requests } = createHarness();
    requests.on('score', () => {});

    expect(requests.accept('{"event":"other","data":1}')).toEqual({
      handled: false,
      parsed: { event: 'other', data: 1 },
    });
  });

  it('leaves application messages that spell a reply but correlate to nothing for the app', async () => {
    const { requests } = createHarness();
    const received: unknown[] = [];
    requests.on('score', (data) => received.push(data));

    const pending = requests.request('room.get');
    // The protocol read runs (a listener is armed, a request is pending), but
    // neither id is one THIS client minted: both are application traffic.
    expect(requests.accept('{"id":"42","data":{"x":1}}')).toEqual({
      handled: false,
      parsed: { id: '42', data: { x: 1 } },
    });
    expect(requests.accept('{"id":"abc"}')).toEqual({ handled: false, parsed: { id: 'abc' } });
    await expect(Promise.race([pending, Promise.resolve('still-pending')])).resolves.toBe(
      'still-pending',
    );
    expect(received).toEqual([]);

    // The real reply, when it comes, still settles it.
    requests.accept('{"id":"r1","data":{"name":"lobby"}}');
    await expect(pending).resolves.toEqual({ name: 'lobby' });
  });

  it('leaves a reply-shaped frame for an id larger than any this client minted', async () => {
    const { requests } = createHarness();

    const pending = requests.request('x');
    // r1 is in flight; r999 was never minted here.
    expect(requests.accept('{"id":"r999","data":"someone else"}')).toEqual({
      handled: false,
      parsed: { id: 'r999', data: 'someone else' },
    });
    requests.disconnect();
    await expect(pending).rejects.toBeInstanceOf(RealtimeDisconnectedError);
  });

  it('leaves a non-canonical minted spelling — r01 — for the application', async () => {
    const { requests } = createHarness();

    const pending = requests.request('x');
    // The client mints `r1`; `r01` is a DIFFERENT string that only numerically
    // collides, so it is application traffic even while `r1` exists.
    expect(requests.accept('{"id":"r01","data":"not ours"}')).toEqual({
      handled: false,
      parsed: { id: 'r01', data: 'not ours' },
    });

    // The real reply still settles the request.
    requests.accept('{"id":"r1","data":"ours"}');
    await expect(pending).resolves.toBe('ours');
  });

  it('recognises a late reply even with nothing pending and no listener', () => {
    const { requests, sleeps } = createHarness();

    const pending = requests.request('slow', undefined, { timeoutMs: 20 });
    sleeps[0]?.resolve();
    void pending.catch(() => {});

    // Deadline fired, entry gone, nobody subscribed — the minted id is what
    // keeps the protocol read armed, so the late reply is dropped here rather
    // than delivered to onMessage as `{ id, data }`.
    expect(requests.hasInterest()).toBe(true);
    expect(requests.accept('{"id":"r1","data":"late"}')).toEqual({ handled: true });
  });

  it('refuses an empty event name: emit throws, request rejects, and no id is minted', async () => {
    const { requests, frames } = createHarness();

    expect(() => requests.emit('')).toThrow(TypeError);
    expect(() => requests.emit('')).toThrow(/emit\.event.*non-empty string/);
    await expect(requests.request('')).rejects.toBeInstanceOf(TypeError);
    await expect(requests.request('')).rejects.toThrow(/request\.event.*non-empty string/);
    expect(frames).toEqual([]);

    // The refused requests minted no correlation id: the next real one is r1.
    const pending = requests.request('x');
    expect(frames).toEqual(['{"event":"x","id":"r1"}']);
    requests.disconnect();
    await expect(pending).rejects.toBeInstanceOf(RealtimeDisconnectedError);
  });

  it('does not treat an application message that carries the pending id as a reply', async () => {
    const { requests } = createHarness();

    const pending = requests.request('room.get');
    // A member beyond `id`/`data`/`error` is application traffic, whatever its
    // id spells — it reaches onMessage, and the request stays in flight.
    expect(requests.accept('{"id":"r1","text":"hello"}')).toEqual({
      handled: false,
      parsed: { id: 'r1', text: 'hello' },
    });
    await expect(Promise.race([pending, Promise.resolve('still-pending')])).resolves.toBe(
      'still-pending',
    );

    // The real reply, when it comes, still settles it.
    requests.accept('{"id":"r1","data":{"name":"lobby"}}');
    await expect(pending).resolves.toEqual({ name: 'lobby' });
  });

  it('takes a reply-shaped frame for the reply even when an event listener could match', async () => {
    const { requests } = createHarness();
    const received: unknown[] = [];
    requests.on('r1', (data) => received.push(data));

    const pending = requests.request('x');
    // No `event` member: a reply, and replies are consumed before listeners.
    expect(requests.accept('{"id":"r1","data":3}')).toEqual({ handled: true });

    await expect(pending).resolves.toBe(3);
    expect(received).toEqual([]);
  });

  it('delivers a frame with an event member to its listener, never as a reply', async () => {
    const { requests } = createHarness();
    const received: unknown[] = [];
    requests.on('score', (data) => received.push(data));

    const pending = requests.request('x');
    expect(requests.accept('{"id":"r1","event":"score","data":3}')).toEqual({ handled: true });

    await expect(Promise.race([pending, Promise.resolve('still-pending')])).resolves.toBe(
      'still-pending',
    );
    expect(received).toEqual([3]);
    requests.disconnect();
    await expect(pending).rejects.toBeInstanceOf(RealtimeDisconnectedError);
  });

  it.each([
    ['invalid JSON', 'not-json'],
    ['a JSON scalar', '42'],
    ['JSON null', 'null'],
    ['a JSON array', '[1]'],
  ])('does not consume %s', (_name, frame) => {
    const { requests } = createHarness();

    const accepted = requests.accept(frame);
    expect(accepted.handled).toBe(false);
    if (frame === 'not-json') {
      // Unparseable text has no value to hand back; the client parses it itself.
      expect('parsed' in accepted).toBe(false);
    }
  });
});

/** A minimal transport double, matching the client tests' socket fake. */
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

  open(): void {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
  }

  receive(data: unknown): void {
    this.onmessage?.(new MessageEvent('message', { data }));
  }
}

describe('realtime client request wiring', () => {
  it('exposes emit, request and on over one socket, keeping protocol frames off onMessage', async () => {
    const socket = new FakeSocket();
    const received: unknown[] = [];
    const errors: unknown[] = [];
    const client = createRealtimeClient({
      url: 'wss://example.test/events',
      webSocket: () => socket,
      timing: createTiming().timing,
      onMessage: (message) => received.push(message.data),
      onError: (error) => errors.push(error),
    });
    try {
      // Before the socket opens there is nowhere to write: emit throws, and a
      // request rejects through its promise rather than out of the call.
      expect(() => client.emit('x')).toThrow(RealtimeDisconnectedError);
      const disconnected: unknown = await client.request('x').catch((error: unknown) => error);
      expect(disconnected).toBeInstanceOf(RealtimeDisconnectedError);
      expect(httpStatusHintOf(disconnected)?.status).toBe(503);

      socket.open();
      client.emit('chat.send', { text: 'hi' });
      expect(socket.sent).toEqual(['{"event":"chat.send","data":{"text":"hi"}}']);

      const pushed: unknown[] = [];
      client.on('score', (data) => pushed.push(data));

      const pending = client.request('room.get', { id: 1 });
      // The refused pre-open request consumed id r1; this one is r2.
      expect(socket.sent.at(-1)).toBe('{"event":"room.get","data":{"id":1},"id":"r2"}');

      socket.receive('{"id":"r2","data":{"name":"lobby"}}');
      await expect(pending).resolves.toEqual({ name: 'lobby' });

      socket.receive('{"event":"score","data":9}');
      socket.receive('42');
      expect(pushed).toEqual([9]);
      // Only the scalar reached the application: the acknowledgement and the
      // push were the protocol's own.
      expect(received).toEqual([42]);
      expect(errors).toEqual([]);
    } finally {
      client.close();
    }
  });

  it('refuses a request sent synchronously from the closed state callback', async () => {
    const socket = new FakeSocket();
    let attempted: Promise<unknown> | undefined;
    const client = createRealtimeClient({
      url: 'wss://example.test/events',
      webSocket: () => socket,
      timing: createTiming().timing,
      onMessage: () => {},
      onStateChange: (state) => {
        if (state === 'closed') attempted = client.request('room.get');
      },
    });
    socket.open();
    client.close();

    expect(socket.sent).toEqual([]);
    expect(attempted).toBeDefined();
    await expect(attempted).rejects.toBeInstanceOf(RealtimeDisconnectedError);
  });

  it('rejects a pending request when the client closes', async () => {
    const socket = new FakeSocket();
    const client = createRealtimeClient({
      url: 'wss://example.test/events',
      webSocket: () => socket,
      timing: createTiming().timing,
      onMessage: () => {},
    });
    socket.open();
    const pending = client.request('room.get');
    client.close();

    const error: unknown = await pending.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RealtimeDisconnectedError);
    expect(httpStatusHintOf(error)).toBeUndefined();
  });

  it('rejects at once with the 404 a server answers for an event nothing handles', async () => {
    const socket = new FakeSocket();
    const client = createRealtimeClient({
      url: 'wss://example.test/events',
      webSocket: () => socket,
      timing: createTiming().timing,
      onMessage: () => {},
    });
    socket.open();

    const pending = client.request('missing');
    expect(socket.sent.at(-1)).toBe('{"event":"missing","id":"r1"}');
    socket.receive('{"id":"r1","error":{"status":404,"title":"Not Found"}}');
    const error = await rejection(pending);

    expect(error).toBeInstanceOf(RealtimeAckError);
    expect((error as RealtimeAckError).status).toBe(404);
    expect((error as RealtimeAckError).title).toBe('Not Found');
    client.close();
  });

  it('throws the serialization TypeError from emit and rejects it through request', async () => {
    const socket = new FakeSocket();
    const client = createRealtimeClient({
      url: 'wss://example.test/events',
      webSocket: () => socket,
      timing: createTiming().timing,
      onMessage: () => {},
    });
    socket.open();
    const cycle: { self?: unknown } = {};
    cycle.self = cycle;

    expect(() => client.emit('x', 1n)).toThrow(TypeError);
    await expect(client.request('x', cycle)).rejects.toBeInstanceOf(TypeError);
    // Neither dead request left a frame on the socket.
    expect(socket.sent).toEqual([]);
    client.close();
  });

  it('drops a reply that arrives after its deadline, delivering it nowhere', async () => {
    const socket = new FakeSocket();
    const { timing, sleeps } = createTiming();
    const seen: unknown[] = [];
    const client = createRealtimeClient({
      url: 'wss://example.test/events',
      webSocket: () => socket,
      timing,
      onMessage: (message) => seen.push(message.data),
    });
    socket.open();

    // A subscription keeps the protocol read armed: while the client listens
    // for pushes at all, a reply-shaped frame is the protocol's to judge, and
    // a dead correlation is dropped rather than delivered.
    const unsubscribe = client.on('score', () => {});

    const pending = client.request('slow', undefined, { timeoutMs: 20 });
    sleeps[0]?.resolve();
    await expect(pending).rejects.toBeInstanceOf(RealtimeAckTimeoutError);

    // The late reply is consumed by the protocol and dropped: it reaches
    // neither the settled request, nor any listener, nor onMessage.
    socket.receive('{"id":"r1","data":"late"}');
    expect(seen).toEqual([]);
    unsubscribe();
    client.close();
  });

  it('drops a late reply over the wire with nothing pending and no listener armed', async () => {
    const socket = new FakeSocket();
    const { timing, sleeps } = createTiming();
    const seen: unknown[] = [];
    const client = createRealtimeClient({
      url: 'wss://example.test/events',
      webSocket: () => socket,
      timing,
      onMessage: (message) => seen.push(message.data),
    });
    socket.open();

    const pending = client.request('slow', undefined, { timeoutMs: 20 });
    sleeps[0]?.resolve();
    await expect(pending).rejects.toBeInstanceOf(RealtimeAckTimeoutError);

    // The deadline fired, the entry is gone and nobody subscribes — but the
    // client minted `r1`, so the protocol read still runs and drops the late
    // reply instead of parsing it into onMessage.
    socket.receive('{"id":"r1","data":"late"}');
    expect(seen).toEqual([]);
    client.close();
  });

  it('skips the protocol read when nothing is pending or subscribed, so a custom parse sees raw text', () => {
    const socket = new FakeSocket();
    const parseCalls: string[] = [];
    const jsonParse = vi.spyOn(JSON, 'parse');
    const client = createRealtimeClient<{ event: string }>({
      url: 'wss://example.test/events',
      webSocket: () => socket,
      timing: createTiming().timing,
      parse: (text) => {
        parseCalls.push(text);
        return { event: text };
      },
      onMessage: () => {},
    });
    try {
      socket.open();

      // Not JSON at all: the application's protocol, never ours. No request is
      // in flight and no listener is subscribed, so the protocol read — and
      // with it `JSON.parse` — must not run behind the application's parse.
      socket.receive('app-hello');
      socket.receive('{"event":"app.frame"}');

      expect(parseCalls).toEqual(['app-hello', '{"event":"app.frame"}']);
      expect(jsonParse).not.toHaveBeenCalled();
    } finally {
      jsonParse.mockRestore();
      client.close();
    }
  });
});
