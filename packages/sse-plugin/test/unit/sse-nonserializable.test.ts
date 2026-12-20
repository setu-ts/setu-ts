/**
 * Records what a non-JSON-serializable `SseMessage.data` does at runtime, and
 * why M74's narrowing of that member to `JsonValue` is the fix rather than a
 * runtime guard.
 *
 * Every case here needs the compiler defeated by a cast, which is the point:
 * after the narrowing these paths are unreachable from typed source. The
 * behaviour they document is genuinely divergent and would be a poor thing to
 * discover in production —
 *
 * - `conn.send(msg)` throws to the caller;
 * - `channel.publish(msg)` throws synchronously BEFORE any delivery — with
 *   or without a backplane — because the message is encoded FIRST, so a
 *   non-serializable payload reaches neither a member nor the transport.
 *
 * The swallow remains for the one case it exists to serve: a member whose send
 * fails MID-fan-out must not abort the broadcast of a valid message. The type
 * removes the payload before it can reach any of these paths.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { HandlerResult, ISseConnection, SseMessage } from '@setu-ts/common';
import { ChannelRegistry, SseChannelImpl } from '../../src/channels/channel-registry.ts';
import { encodeSseMessage } from '../../src/utils/sse-frame.ts';

/** A payload the compiler now refuses; only a cast can produce one. */
const bigintPayload = { balance: 10n } as unknown as SseMessage['data'];

function recordingConn(received: SseMessage[]): ISseConnection {
  return {
    get id() {
      return 'c1';
    },
    get lastEventId() {
      return null;
    },
    get isOpen() {
      return true;
    },
    get result(): HandlerResult {
      return undefined as unknown as HandlerResult;
    },
    send(msg: SseMessage): void {
      // Encoding here rather than storing raw is what makes this fixture
      // honour the real contract: SseConnection.send encodes, and the encode is
      // where a non-serializable payload actually fails.
      encodeSseMessage(msg);
      received.push(msg);
    },
    comment(): void {},
    close(): void {},
  };
}

describe('non-serializable SSE data (M74 / X3-8)', () => {
  it('makes the frame encoder throw', () => {
    expect(() => encodeSseMessage({ data: bigintPayload })).toThrow(TypeError);
  });

  it('is refused by a channel publish with no backplane — no delivery, the error propagates', () => {
    const received: SseMessage[] = [];
    const channel = new SseChannelImpl('deploys');
    channel.add(recordingConn(received));

    // The same payload now throws out of publish before ANY delivery — the
    // encode runs first, so nothing reaches the member and nothing is forwarded.
    expect(() => {
      channel.publish({ data: bigintPayload });
    }).toThrow(TypeError);
    expect(received).toEqual([]);
  });

  it('throws synchronously out of publish when a backplane is registered', () => {
    // Same payload, same call, as with no backplane — the encode now runs
    // before any delivery or forwarding, so the publisher is never reached.
    const registry = new ChannelRegistry(() => {
      throw new Error('the backplane publisher must not run for an unencodable message');
    });

    expect(() => {
      registry.get('deploys').publish({ data: bigintPayload });
    }).toThrow(TypeError);
  });

  it('normalizes the non-finite numbers to null on the wire, silently', () => {
    // The one category the narrowed type ADMITS and JSON does not round-trip.
    // No cast is needed — `NaN`/`Infinity`/`-Infinity` are members of `number`
    // and TypeScript cannot subset it — so this is not a rejection path but a
    // silent value change, which is exactly why the JsonValue JSDoc names it.
    expect(encodeSseMessage({ data: NaN })).toBe('data: null\n\n');
    expect(encodeSseMessage({ data: Infinity })).toBe('data: null\n\n');
    expect(encodeSseMessage({ data: -Infinity })).toBe('data: null\n\n');
    expect(encodeSseMessage({ data: { ratio: NaN, cap: Infinity } })).toBe(
      'data: {"ratio":null,"cap":null}\n\n',
    );
    expect(encodeSseMessage({ data: [1, NaN, Infinity] })).toBe('data: [1,null,null]\n\n');
  });

  it('delivers a non-finite payload rather than dropping it', () => {
    // Contrast with the bigint case above: nothing throws, so every member
    // receives the frame — with the value changed. A publisher that needs the
    // distinction must send the number as a string.
    const received: SseMessage[] = [];
    const channel = new SseChannelImpl('metrics');
    channel.add(recordingConn(received));

    channel.publish({ data: { ratio: NaN } });

    expect(received).toHaveLength(1);
    expect(encodeSseMessage(received[0] as SseMessage)).toBe('data: {"ratio":null}\n\n');
  });

  it('delivers every JSON-safe payload the narrowed type admits', () => {
    // The positive half: what the type accepts, the encoder writes.
    const received: SseMessage[] = [];
    const channel = new SseChannelImpl('deploys');
    channel.add(recordingConn(received));

    channel.publish({ data: { build: 412, tags: ['live'], note: undefined } });

    expect(received).toHaveLength(1);
    expect(encodeSseMessage(received[0] as SseMessage)).toBe(
      'data: {"build":412,"tags":["live"]}\n\n',
    );
  });
});
