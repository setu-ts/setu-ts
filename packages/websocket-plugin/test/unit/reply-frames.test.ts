/**
 * The acknowledgement reply writers (`src/events/reply-frames.ts`).
 *
 * They are this plugin's private half of the event protocol — deliberately not
 * on its barrel, so only the service can answer a request — and are asserted by
 * the exact JSON they put on the wire, because that text is what a client
 * parses.
 */

import { describe, expect, it } from 'vitest';
import type { IWebSocketConnection } from '@setu-ts/common';
import { withHttpStatusHint } from '@setu-ts/common';
import { HttpError } from '@setu-ts/exceptions';
import { acknowledgementErrorFor } from '../../src/events/event-dispatch.ts';
import { MASKED_ACK_ERROR, sendAck, sendAckError } from '../../src/events/reply-frames.ts';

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

describe('sendAck', () => {
  it('writes the id and the handler value', () => {
    const { conn, frames } = recordingConnection();

    sendAck(conn, '7', { accepted: true });

    expect(frames).toEqual(['{"id":"7","data":{"accepted":true}}']);
  });

  it('writes only the id when the handler resolved nothing', () => {
    const { conn, frames } = recordingConnection();

    sendAck(conn, '7');

    expect(frames).toEqual(['{"id":"7"}']);
  });

  it('refuses to write on a connection that is not open, rather than swallowing it', () => {
    const { conn } = recordingConnection();
    const closed: IWebSocketConnection = {
      ...conn,
      sendJson(): void {
        throw new Error('Cannot send on WebSocket connection conn-1: it is not open');
      },
    };

    expect(() => sendAck(closed, '7', 1n)).toThrow('it is not open');
  });
});

describe('sendAckError', () => {
  it('writes the status and title and nothing else', () => {
    const { conn, frames } = recordingConnection();

    sendAckError(conn, '7', { status: 404, title: 'Not Found' });

    expect(frames).toEqual(['{"id":"7","error":{"status":404,"title":"Not Found"}}']);
  });

  it('masks with 500 and a generic title, and never a message', () => {
    const { conn, frames } = recordingConnection();

    sendAckError(conn, '9', MASKED_ACK_ERROR);

    expect(frames).toEqual(['{"id":"9","error":{"status":500,"title":"Internal Server Error"}}']);
  });
});

describe('event error fields', () => {
  const url = 'https://user:password@example.test';
  const masked = 'https://***@example.test';
  const hint = { status: 400, title: `Invalid ${url}`, detail: `Check ${url}` };

  it('prefers hint fields and masks credentials in formatted values and keys', () => {
    const error = new HttpError(400, 'original text', { original: true });
    const hinted = withHttpStatusHint(error, {
      ...hint,
      details: {
        [url]: [new URL(url), { toJSON: () => ({ endpoint: url }) }, Object(url) as unknown],
      },
    });
    expect(acknowledgementErrorFor(hinted)).toEqual({
      status: 400,
      title: `Invalid ${masked}`,
      detail: `Check ${masked}`,
      details: { [masked]: [`${masked}/`, { endpoint: masked }, masked] },
    });
  });

  it('reads fields from a named HttpError subclass', () => {
    class InputError extends HttpError {
      override name = 'InputError';
    }
    expect(acknowledgementErrorFor(new InputError(400, 'Check the input', { url }))).toEqual({
      status: 400,
      title: 'Bad Request',
      detail: 'Check the input',
      details: { url: masked },
    });
  });

  it('ignores fields on errors outside the HttpError hierarchy', () => {
    const error = Object.assign(new Error('private text'), { details: { url } });
    const body = acknowledgementErrorFor(withHttpStatusHint(error, hint));
    expect(body).toEqual({ status: 400, title: `Invalid ${masked}`, detail: `Check ${masked}` });
  });

  it('omits fields that cannot be read or serialized', () => {
    const broken = new HttpError(400, 'Check the input', { count: 1n });
    const unreadable = new HttpError(400, 'Check the input');
    Object.defineProperty(unreadable, 'details', {
      get() {
        throw new Error('details unreadable');
      },
    });
    const nameUnreadable = new HttpError(400, 'Check the input');
    Object.defineProperty(nameUnreadable, 'name', {
      get() {
        throw new Error('name unreadable');
      },
    });
    const cycle: Record<string, unknown> = {};
    cycle['self'] = cycle;
    for (const error of [
      broken,
      unreadable,
      nameUnreadable,
      new HttpError(400, 'Check the input', cycle),
    ]) {
      expect(acknowledgementErrorFor(error)).toEqual({
        status: 400,
        title: 'Bad Request',
        detail: 'Check the input',
      });
    }
  });
});
