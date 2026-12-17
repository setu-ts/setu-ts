/**
 * The realtime event envelope: one parser over untrusted text frames, and the
 * push writer for server-initiated events.
 *
 * The parser is a table because its whole job is a decision per input shape;
 * the push writer is asserted by the exact JSON it puts on the wire, because
 * that text is what a client parses. The acknowledgement reply writers live in
 * the WebSocket plugin (they are its private half of the protocol) and are
 * tested there.
 */

import { describe, expect, it } from 'vitest';
import type { IWebSocketConnection } from '../../src/services/websocket.ts';
import { NO_ACKNOWLEDGEMENT, parseEventFrame, sendEvent } from '../../src/realtime-events.ts';

/** The longest id an event frame may carry, as the parser enforces it. */
const MAX_ID_LENGTH = 64;

/** A connection double that records the frames it is asked to write. */
function recordingConnection(): { conn: IWebSocketConnection; frames: string[] } {
  const frames: string[] = [];
  const conn: IWebSocketConnection = {
    id: 'conn-1',
    path: '/ws',
    readyState: 'open',
    isOpen: true,
    data: new Map(),
    send(data): void {
      frames.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
    },
    sendJson<T>(payload: T): void {
      frames.push(JSON.stringify(payload));
    },
    close(): void {},
  };
  return { conn, frames };
}

describe('parseEventFrame', () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly frame: string;
    readonly expected: ReturnType<typeof parseEventFrame>;
  }> = [
    {
      name: 'a bare event is a valid request with no data and no id',
      frame: '{"event":"chat.send"}',
      expected: { kind: 'event', event: { event: 'chat.send' } },
    },
    {
      name: 'data is carried through verbatim',
      frame: '{"event":"chat.send","data":{"text":"hi","n":[1,2]}}',
      expected: {
        kind: 'event',
        event: { event: 'chat.send', data: { text: 'hi', n: [1, 2] } },
      },
    },
    {
      name: 'a null data member is present, not absent',
      frame: '{"event":"x","data":null}',
      expected: { kind: 'event', event: { event: 'x', data: null } },
    },
    {
      name: 'a one-character id is valid',
      frame: '{"event":"x","id":"a"}',
      expected: { kind: 'event', event: { event: 'x', id: 'a' } },
    },
    {
      name: `a ${String(MAX_ID_LENGTH)}-character id is valid`,
      frame: `{"event":"x","id":"${'a'.repeat(MAX_ID_LENGTH)}"}`,
      expected: {
        kind: 'event',
        event: { event: 'x', id: 'a'.repeat(MAX_ID_LENGTH) },
      },
    },
    {
      name: 'printable ASCII punctuation is a valid id',
      frame: '{"event":"x","id":"a-1_b.c ~"}',
      expected: { kind: 'event', event: { event: 'x', id: 'a-1_b.c ~' } },
    },
    {
      name: 'a missing event member is not a request',
      frame: '{"data":1}',
      expected: { kind: 'not-a-request' },
    },
    {
      name: 'a non-string event member is not a request',
      frame: '{"event":5}',
      expected: { kind: 'not-a-request' },
    },
    {
      name: 'an empty event name is not a request: no route can hold it',
      frame: '{"event":""}',
      expected: { kind: 'not-a-request' },
    },
    {
      name: 'a null event member is not a request',
      frame: '{"event":null}',
      expected: { kind: 'not-a-request' },
    },
    {
      name: 'a zero-length id is a malformed request',
      frame: '{"event":"x","id":""}',
      expected: { kind: 'invalid-request' },
    },
    {
      name: `a ${String(MAX_ID_LENGTH + 1)}-character id is a malformed request`,
      frame: `{"event":"x","id":"${'a'.repeat(MAX_ID_LENGTH + 1)}"}`,
      expected: { kind: 'invalid-request' },
    },
    {
      name: 'a control character in the id is a malformed request',
      frame: '{"event":"x","id":"a\\u0000b"}',
      expected: { kind: 'invalid-request' },
    },
    {
      name: 'a tab in the id is a malformed request',
      frame: '{"event":"x","id":"a\\tb"}',
      expected: { kind: 'invalid-request' },
    },
    {
      name: 'DEL in the id is a malformed request',
      frame: '{"event":"x","id":"a\\u007fb"}',
      expected: { kind: 'invalid-request' },
    },
    {
      name: 'a non-ASCII character in the id is a malformed request',
      frame: '{"event":"x","id":"é"}',
      expected: { kind: 'invalid-request' },
    },
    {
      name: 'a non-string id is a malformed request',
      frame: '{"event":"x","id":7}',
      expected: { kind: 'invalid-request' },
    },
    {
      name: 'an invalid JSON frame is not a request',
      frame: '{"event":',
      expected: { kind: 'not-a-request' },
    },
    {
      name: 'a plain application string is not a request',
      frame: 'ping',
      expected: { kind: 'not-a-request' },
    },
    {
      name: 'a JSON string is not a request',
      frame: '"chat.send"',
      expected: { kind: 'not-a-request' },
    },
    {
      name: 'a JSON number is not a request',
      frame: '42',
      expected: { kind: 'not-a-request' },
    },
    {
      name: 'JSON null is not a request',
      frame: 'null',
      expected: { kind: 'not-a-request' },
    },
    {
      name: 'a JSON array is not a request',
      frame: '[{"event":"x"}]',
      expected: { kind: 'not-a-request' },
    },
    {
      name: 'an inherited name is only a name, never a lookup',
      frame: '{"event":"__proto__","id":"1"}',
      expected: { kind: 'event', event: { event: '__proto__', id: '1' } },
    },
  ];

  for (const { name, frame, expected } of cases) {
    it(name, () => {
      expect(parseEventFrame(frame)).toEqual(expected);
    });
  }

  it('never throws, whatever the bytes are', () => {
    const hostile = [
      '',
      '{',
      '[]',
      '{"event":{}}',
      '{"event":"x","id":{}}',
      '\u0000',
      '{"event":"x","data":{"__proto__":{"polluted":true}}}',
    ];
    for (const frame of hostile) {
      expect(() => parseEventFrame(frame)).not.toThrow();
    }
  });
});

describe('frame writers', () => {
  it('sendEvent writes the envelope a client parses', () => {
    const { conn, frames } = recordingConnection();

    sendEvent(conn, 'chat.message', { from: 'alice', text: 'hi' });

    expect(frames).toEqual(['{"event":"chat.message","data":{"from":"alice","text":"hi"}}']);
  });

  it('sendEvent omits a data member it was not given', () => {
    const { conn, frames } = recordingConnection();

    sendEvent(conn, 'room.cleared');

    expect(frames).toEqual(['{"event":"room.cleared"}']);
  });

  it('sendEvent keeps a null payload, which is a value', () => {
    const { conn, frames } = recordingConnection();

    sendEvent(conn, 'x', null);

    expect(frames).toEqual(['{"event":"x","data":null}']);
  });

  it('refuses to write on a connection that is not open, rather than swallowing it', () => {
    const { conn } = recordingConnection();
    const closed: IWebSocketConnection = {
      ...conn,
      sendJson(): void {
        throw new Error('Cannot send on WebSocket connection conn-1: it is not open');
      },
    };

    expect(() => sendEvent(closed, 'x')).toThrow('it is not open');
  });
});

describe('NO_ACKNOWLEDGEMENT', () => {
  it('is a symbol, so no serialized value can collide with it', () => {
    expect(typeof NO_ACKNOWLEDGEMENT).toBe('symbol');
  });
});
