/**
 * Unit tests for the SSE frame encoder — pure, spec-shaped output.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { SseMessage } from '@setu-ts/common';
import { encodeSseComment, encodeSseMessage } from '../../src/utils/sse-frame.ts';
import { parseEventStream } from '../fixtures/parse-event-stream.ts';

describe('encodeSseMessage', () => {
  it('should encode a simple string data message', () => {
    const result = encodeSseMessage({ data: 'hello' });
    expect(result).toBe('data: hello\n\n');
  });

  it('should encode multiline data as multiple data: lines', () => {
    const result = encodeSseMessage({ data: 'a\nb' });
    expect(result).toBe('data: a\ndata: b\n\n');
  });

  it('should encode an object data as JSON', () => {
    const result = encodeSseMessage({ data: { n: 1 } });
    expect(result).toBe('data: {"n":1}\n\n');
  });

  it('should include id field', () => {
    const result = encodeSseMessage({ id: '1', data: 'hello' });
    expect(result).toBe('id: 1\ndata: hello\n\n');
  });

  it('should include event field', () => {
    const result = encodeSseMessage({ event: 'tick', data: 'hello' });
    expect(result).toBe('event: tick\ndata: hello\n\n');
  });

  it('should include id and event together', () => {
    const result = encodeSseMessage({ id: '1', event: 'tick', data: { n: 1 } });
    expect(result).toBe('id: 1\nevent: tick\ndata: {"n":1}\n\n');
  });

  it('should include retry field', () => {
    const result = encodeSseMessage({ data: 'hello', retry: 5000 });
    expect(result).toBe('data: hello\nretry: 5000\n\n');
  });

  it('should omit id when not set', () => {
    const result = encodeSseMessage({ data: 'hello' });
    expect(result).not.toContain('id:');
  });

  it('should omit event when not set', () => {
    const result = encodeSseMessage({ data: 'hello' });
    expect(result).not.toContain('event:');
  });

  it('should omit retry when not set', () => {
    const result = encodeSseMessage({ data: 'hello' });
    expect(result).not.toContain('retry:');
  });

  it('should throw TypeError for undefined data', () => {
    // @ts-expect-error — intentionally testing undefined data
    expect(() => encodeSseMessage({ data: undefined })).toThrow(TypeError);
  });

  it('should terminate with exactly two newlines', () => {
    const result = encodeSseMessage({ data: 'hello' });
    expect(result.endsWith('\n\n')).toBe(true);
  });

  it.each(['a\rb', 'a\r\nb', 'a\nb'])(
    'should split data containing line breaks (%s) into one data: line per piece',
    (data) => {
      expect(encodeSseMessage({ data })).toBe('data: a\ndata: b\n\n');
    },
  );

  it('should refuse an id that is not a string', () => {
    const msg = { id: ['a\nb'], data: 'x' } as unknown as SseMessage;
    expect(() => encodeSseMessage(msg)).toThrow(TypeError);
    expect(() => encodeSseMessage(msg)).toThrow('SSE message id must be a string');
  });

  it('should refuse an id containing a line break', () => {
    const msg = { id: '3\ndata: x', data: 'x' };
    expect(() => encodeSseMessage(msg)).toThrow(TypeError);
    expect(() => encodeSseMessage(msg)).toThrow(
      'SSE message id must not contain a line break or NUL',
    );
  });

  it('should refuse an id containing a NUL', () => {
    const msg = { id: 'a\0b', data: 'x' };
    expect(() => encodeSseMessage(msg)).toThrow(TypeError);
    expect(() => encodeSseMessage(msg)).toThrow(
      'SSE message id must not contain a line break or NUL',
    );
  });

  it('should refuse an event that is not a string', () => {
    const msg = { event: 5, data: 'x' } as unknown as SseMessage;
    expect(() => encodeSseMessage(msg)).toThrow(TypeError);
    expect(() => encodeSseMessage(msg)).toThrow('SSE message event must be a string');
  });

  it('should refuse an event containing a line break', () => {
    const msg = { event: 'chat\r\rdata: x', data: 'x' };
    expect(() => encodeSseMessage(msg)).toThrow(TypeError);
    expect(() => encodeSseMessage(msg)).toThrow('SSE message event must not contain a line break');
  });

  it('should refuse undefined data (kept message)', () => {
    const msg = { data: undefined } as unknown as SseMessage;
    expect(() => encodeSseMessage(msg)).toThrow(TypeError);
    expect(() => encodeSseMessage(msg)).toThrow('SSE message data must not be undefined');
  });

  it.each([-1, 1.5, NaN])('should refuse retry %s', (retry) => {
    expect(() => encodeSseMessage({ data: 'x', retry })).toThrow(TypeError);
    expect(() => encodeSseMessage({ data: 'x', retry })).toThrow(
      'SSE message retry must be a non-negative whole number of milliseconds',
    );
  });

  it.each([0, 3000])('should accept retry %s', (retry) => {
    expect(encodeSseMessage({ data: 'hello', retry })).toBe(`data: hello\nretry: ${retry}\n\n`);
  });

  it('reads a getter-backed id exactly once, so a later read cannot forge a line', () => {
    let reads = 0;
    const msg = {
      get id() {
        reads += 1;
        return reads === 1 ? '1' : '1\nevent: forged';
      },
      data: 'x',
    } as SseMessage;

    const encoded = encodeSseMessage(msg);

    expect(reads).toBe(1);
    expect(encoded).not.toContain('event: forged');
    expect(encoded).toBe('id: 1\ndata: x\n\n');
  });

  it('reads a getter-backed event exactly once, so a later read cannot forge a line', () => {
    let reads = 0;
    const msg = {
      get event() {
        reads += 1;
        return reads === 1 ? 'tick' : 'tick\nevent: forged';
      },
      data: 'x',
    } as SseMessage;

    const encoded = encodeSseMessage(msg);

    expect(reads).toBe(1);
    expect(encoded).not.toContain('event: forged');
    expect(encoded).toBe('event: tick\ndata: x\n\n');
  });

  it('should parse a frame with forged fields in data to exactly one event', () => {
    const encoded = encodeSseMessage({
      id: '5',
      event: 'chat',
      data: 'hi\r\revent: admin\rdata: forged',
    });
    const parsed = parseEventStream(encoded);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.type).toBe('chat');
    expect(parsed[0]?.lastEventId).toBe('5');
  });

  it('should parse a frame with a forged blank line in data to exactly one event', () => {
    const encoded = encodeSseMessage({
      id: '6',
      event: 'chat',
      data: 'hi\r\n\r\ndata: forged',
    });
    const parsed = parseEventStream(encoded);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.type).toBe('chat');
    expect(parsed[0]?.lastEventId).toBe('6');
  });
});

describe('encodeSseComment', () => {
  it('should encode a comment frame', () => {
    const result = encodeSseComment('heartbeat');
    expect(result).toBe(': heartbeat\n\n');
  });

  it('should encode a multi-line comment as one comment line per piece', () => {
    const result = encodeSseComment('a\r\nb\rc\nd');
    expect(result).toBe(': a\n: b\n: c\n: d\n\n');
    expect(parseEventStream(result)).toEqual([]);
  });

  it('should encode a single-line comment as exactly the old output', () => {
    expect(encodeSseComment('heartbeat')).toBe(': heartbeat\n\n');
  });

  it('should encode a comment with spaces', () => {
    const result = encodeSseComment('keepalive');
    expect(result).toBe(': keepalive\n\n');
  });

  it('should terminate with exactly two newlines', () => {
    const result = encodeSseComment('test');
    expect(result.endsWith('\n\n')).toBe(true);
  });
});

describe('parseEventStream (test fixture)', () => {
  it('resets the event type after a blank line that dispatched nothing', () => {
    expect(parseEventStream('event: stale\n\ndata: x\n\n')).toEqual([
      { type: 'message', data: 'x', lastEventId: '' },
    ]);
  });

  it('dispatches an empty event type as message', () => {
    expect(parseEventStream('event:\ndata: x\n\n')).toEqual([
      { type: 'message', data: 'x', lastEventId: '' },
    ]);
  });
});
