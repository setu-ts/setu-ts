import { describe, expect, it, vi } from 'vitest';
import {
  closeWebSocket,
  createWebSocketTransport,
} from '../../src/adapters/shared/web-socket-transport.ts';

describe('closing a socket', () => {
  it.each([NaN, Infinity, 1000.5, 999, 1004, 1005, 1006, 1015, 1016, 2999, 5000])(
    'uses 1000 for an unsendable code %s',
    (code) => {
      const close = vi.fn();
      closeWebSocket({ readyState: 1, send() {}, close }, code, 'bye');
      expect(close).toHaveBeenCalledExactlyOnceWith(1000, 'bye');
    },
  );

  it('retries a refused code with the same reason cut at a UTF-8 character boundary', () => {
    const close = vi.fn((code?: number) => {
      if (code !== 1000) throw new DOMException('bad close code', 'InvalidAccessError');
    });
    const prefix = '🐈'.repeat(30) + 'é';
    closeWebSocket({ readyState: 1, send() {}, close }, 1013, prefix + 'é');
    expect(close.mock.calls).toEqual([
      [1013, prefix],
      [1000, prefix],
    ]);
    expect(new TextEncoder().encode(prefix).byteLength).toBe(122);
  });

  it('keeps a reason of exactly 123 bytes, including a leading BOM', () => {
    const close = vi.fn();
    const reason = '\uFEFF' + '🐈'.repeat(30);
    closeWebSocket({ readyState: 1, send() {}, close }, 4000, reason);
    expect(close).toHaveBeenCalledExactlyOnceWith(4000, reason);
  });

  it('throws a socket ownership error without retrying', () => {
    const failure = new Error('socket belongs to another request');
    const close = vi.fn(() => {
      throw failure;
    });
    expect(() => closeWebSocket({ readyState: 1, send() {}, close }, 4000)).toThrow(failure);
    expect(close.mock.calls).toEqual([[4000, undefined]]);
  });

  it('throws when the retry also fails', () => {
    const failure = new DOMException('invalid code', 'InvalidAccessError');
    const close = vi.fn(() => {
      throw failure;
    });
    expect(() => closeWebSocket({ readyState: 1, send() {}, close }, 1013)).toThrow(failure);
    expect(close.mock.calls).toEqual([
      [1013, undefined],
      [1000, undefined],
    ]);
  });

  it('reads buffered bytes live only on sockets that provide them', () => {
    const socket = { readyState: 1, send() {}, close() {} };
    expect('bufferedAmount' in createWebSocketTransport(socket)).toBe(false);
    const buffering = { ...socket, bufferedAmount: 0 };
    const transport = createWebSocketTransport(buffering);
    buffering.bufferedAmount = 123;
    expect(transport.bufferedAmount).toBe(123);
  });
});
