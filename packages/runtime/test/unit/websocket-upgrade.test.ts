import { expect, it, vi } from 'vitest';
import type { WebSocketEventSink } from '@setu-ts/common';
import { setUpgradeIntent } from '@setu-ts/common';
import { createTestContext } from '@setu-ts/testing';
import { upgradeResponse } from '../../../../test/node-helpers.ts';
import { DenoHttpAdapter } from '../../src/adapters/deno/deno-http-adapter.ts';
import { bindDenoSocketToSink } from '../../src/adapters/deno/deno-ws-upgrader.ts';
import type { DenoWebSocketLike } from '../../src/adapters/deno/deno-ws-upgrader.ts';
import {
  finishUpgradeRequest,
  trackWebSocketUpgrade,
} from '../../src/adapters/shared/websocket-upgrade.ts';

function callbacks() {
  return {
    onOpen: vi.fn(),
    onClose: vi.fn(),
    onPong: vi.fn(),
    onMessage: vi.fn(),
    onError: vi.fn(),
  };
}

it('opens and closes the sink once while allowing socket events', () => {
  const sink = callbacks();
  const tracker = trackWebSocketUpgrade({ ...sink, maxMessageBytes: 128 });
  const transport = { readyState: 'open' as const, send() {}, close() {} };
  const end = { code: 1000, reason: '' };
  const failure = new Error('failure');
  expect(tracker.events.maxMessageBytes).toBe(128);
  tracker.events.onMessage('too early');
  tracker.events.onPong?.();
  tracker.events.onOpen(transport);
  tracker.events.onOpen(transport);
  tracker.events.onMessage('live');
  tracker.events.onPong?.();
  tracker.events.onError(failure);
  expect(tracker.refuse('Handshake failed')).toBe(false);
  tracker.events.onClose(end);
  tracker.events.onClose(end);
  tracker.events.onMessage('too late');
  tracker.events.onPong?.();
  tracker.events.onError(failure);
  expect(sink.onOpen).toHaveBeenCalledExactlyOnceWith(transport);
  expect(sink.onMessage).toHaveBeenCalledExactlyOnceWith('live');
  expect(sink.onPong).toHaveBeenCalledOnce();
  expect(sink.onError).toHaveBeenCalledExactlyOnceWith(failure);
  expect(sink.onClose).toHaveBeenCalledExactlyOnceWith(end);
});

it('does not open a refused handshake, even when its close callback throws', () => {
  const sink = callbacks();
  sink.onClose.mockImplementation(() => {
    throw new Error('close callback failed');
  });
  const tracker = trackWebSocketUpgrade(sink);
  expect(tracker.refuse('Handshake refused')).toBe(true);
  tracker.events.onOpen({ readyState: 'open', send() {}, close() {} });
  expect(tracker.refuse('Handshake refused')).toBe(false);
  expect(sink.onClose).toHaveBeenCalledExactlyOnceWith({ code: 1006, reason: 'Handshake refused' });
  expect(sink.onOpen).not.toHaveBeenCalled();
});

it('settles an intent even when the framework throws synchronously', () => {
  const { request } = createTestContext();
  const sink: WebSocketEventSink = callbacks();
  const finish = vi.fn();
  const failure = new Error('framework threw');
  expect(() =>
    finishUpgradeRequest(
      request,
      (input) => {
        setUpgradeIntent(input, { sink });
        throw failure;
      },
      finish,
    ),
  ).toThrow(failure);
  expect(sink.onClose).toHaveBeenCalledExactlyOnceWith({ code: 1006, reason: 'Handshake failed' });
  expect(finish).not.toHaveBeenCalled();
});

it('keeps a framework failure on a plain request', async () => {
  const { request } = createTestContext();
  const failure = new Error('framework rejected');
  const finish = vi.fn();
  await expect(
    finishUpgradeRequest(request, () => Promise.reject(failure), finish),
  ).rejects.toThrow(failure);
  expect(finish).not.toHaveBeenCalled();
});

function denoSocket(): DenoWebSocketLike {
  return {
    readyState: 1,
    send() {},
    close() {},
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
  };
}

function denoHandshake(): Request {
  return new Request('http://localhost/ws', {
    headers: {
      upgrade: 'websocket',
      connection: 'Upgrade',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
      'sec-websocket-version': '13',
    },
  });
}

it('passes a negotiated protocol and the idle timeout in rounded-up seconds to Deno', async () => {
  const upgradeWebSocket = vi.fn(() => ({ socket: denoSocket(), response: upgradeResponse() }));
  const adapter = new DenoHttpAdapter({
    serve: () => ({ shutdown: () => Promise.resolve() }),
    upgradeWebSocket,
  });
  adapter.setHandler((request) => {
    setUpgradeIntent(request, { sink: { ...callbacks(), idleTimeoutMs: 1001 }, protocol: 'chat' });
    return createTestContext().response;
  });
  const request = denoHandshake();
  expect((await adapter.fetch(request)).status).toBe(101);
  expect(upgradeWebSocket).toHaveBeenCalledExactlyOnceWith(request, {
    protocol: 'chat',
    idleTimeout: 2,
  });
});

it('releases an aborted request without calling Deno', async () => {
  const upgradeWebSocket = vi.fn(() => ({ socket: denoSocket(), response: upgradeResponse() }));
  const adapter = new DenoHttpAdapter({
    serve: () => ({ shutdown: () => Promise.resolve() }),
    upgradeWebSocket,
  });
  const sink = callbacks();
  adapter.setHandler((request) => {
    setUpgradeIntent(request, { sink });
    return createTestContext().response;
  });
  const abort = new AbortController();
  const request = new Request(denoHandshake(), { signal: abort.signal });
  abort.abort();
  const response = await adapter.fetch(request);
  expect(response.status).toBe(400);
  expect(await response.text()).toBe('');
  expect(upgradeWebSocket).not.toHaveBeenCalled();
  expect(sink.onClose).toHaveBeenCalledExactlyOnceWith({ code: 1006, reason: 'Handshake refused' });
});

it('settles an error from Deno that happens before the socket opens', () => {
  const socket = denoSocket();
  const sink = callbacks();
  bindDenoSocketToSink(socket, sink);
  socket.onerror?.({ type: 'error' });
  socket.onclose?.({ code: 1006, reason: '' });
  expect(sink.onError).toHaveBeenCalledExactlyOnceWith(new Error('WebSocket transport error'));
  expect(sink.onClose).toHaveBeenCalledExactlyOnceWith({ code: 1006, reason: 'Handshake failed' });
  expect(sink.onOpen).not.toHaveBeenCalled();
});
