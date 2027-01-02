import { describe, it, expect } from 'vitest';
import { json } from '../../src/loop/messages.ts';

describe('JSON persisted for a run', () => {
  it('removes U+0000 from strings and object keys', () => {
    expect(json({ text: 'a\u0000b\u0000' })).toEqual({ text: 'ab' });
    expect(json([{ role: 'user', content: '\u0000\u0000' }])).toEqual([
      { role: 'user', content: '' },
    ]);
    expect(json({ 'k\u0000x': 1 })).toEqual({ kx: 1 });
    expect(JSON.stringify(json({ text: 'a\u0000b' }))).toBe('{"text":"ab"}');
  });

  it('replaces a lone surrogate with U+FFFD', () => {
    expect(json('\uD800')).toBe('\uFFFD');
    expect(json({ v: ['\uDE00'] })).toEqual({ v: ['\uFFFD'] });
    expect(json({ 'k\uDC00': 1 })).toEqual({ 'k\uFFFD': 1 });
  });

  it('keeps well-formed text byte for byte', () => {
    expect(json('plain')).toBe('plain');
    expect(json('a\uD83D\uDE00b')).toBe('a\uD83D\uDE00b');
    expect(json({ text: 'plain', nested: { list: [1, true, null] } })).toEqual({
      text: 'plain',
      nested: { list: [1, true, null] },
    });
    const path = 'C:\\u0000 \\ud800 \\\\u0000 "quoted"\n\u0001';
    expect(json({ [path]: path })).toEqual({ [path]: path });
    // A tool returning nothing records null; JSON.stringify(undefined) is not JSON.
    expect(json(undefined)).toBe(null);
  });
});
