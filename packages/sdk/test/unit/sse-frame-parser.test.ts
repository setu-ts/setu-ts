/** Tests the internal incremental SSE wire parser. */

import { describe, expect, it } from 'vitest';
import { MAX_EVENT_CHARS, OVERSIZED, SseFrameParser } from '../../src/realtime/sse-frame-parser.ts';
import type { ParsedSseFrame } from '../../src/realtime/sse-frame-parser.ts';

/** A parser whose oversized markers are counted apart from the frames. */
function countingParser(skips: number[]): { push(chunk: string): ParsedSseFrame[] } {
  const parser = new SseFrameParser();
  return {
    push: (chunk) =>
      parser.push(chunk).filter((frame): frame is ParsedSseFrame => {
        if (frame === OVERSIZED) skips.push(1);
        return frame !== OVERSIZED;
      }),
  };
}

describe('SseFrameParser', () => {
  it('parses a complete event with every supported field', () => {
    const parser = new SseFrameParser();

    expect(parser.push('id: 7\nevent: score\ndata: {"home":1}\nretry: 250\n\n')).toEqual([
      { id: '7', event: 'score', data: '{"home":1}', retry: 250 },
    ]);
  });

  it('joins multi-line data with a newline and strips one optional space', () => {
    const parser = new SseFrameParser();

    expect(parser.push('event: note\ndata: first\ndata:  second\n\n')).toEqual([
      { event: 'note', data: 'first\n second' },
    ]);
  });

  it('accepts a leading BOM and every SSE line ending', () => {
    const parser = new SseFrameParser();

    expect(parser.push('\uFEFFevent: tick\rdata: 1\r\n\r\n')).toEqual([
      { event: 'tick', data: '1' },
    ]);
  });

  it('discards comment frames and does not leak heartbeat payloads', () => {
    const parser = new SseFrameParser();

    expect(parser.push(': heartbeat\n\ndata: {"ok":true}\n\n')).toEqual([{ data: '{"ok":true}' }]);
  });

  it('retains partial lines and frames until later chunks complete them', () => {
    const parser = new SseFrameParser();

    expect(parser.push('id: resume\ndata: {"n"')).toEqual([]);
    expect(parser.push(':2}\n\n')).toEqual([{ id: 'resume', data: '{"n":2}' }]);
  });

  it('emits a retry-only frame so its consumer can update reconnect delay', () => {
    const parser = new SseFrameParser();

    expect(parser.push('retry: 1000\n\n')).toEqual([{ retry: 1000 }]);
  });

  it('ignores retry values that are not decimal integers', () => {
    const parser = new SseFrameParser();

    expect(parser.push('retry: 1.5\n\nretry: -1\n\nretry: 200\n\n')).toEqual([{ retry: 200 }]);
  });

  it("ignores retry values outside JavaScript's safe integer range", () => {
    const parser = new SseFrameParser();

    expect(parser.push(`retry: ${'9'.repeat(400)}\n\n`)).toEqual([]);
  });

  it('ignores id values containing a null character', () => {
    const parser = new SseFrameParser();

    expect(parser.push('id: a\u0000b\ndata: x\n\n')).toEqual([{ data: 'x' }]);
  });

  it('keeps the BOM strip armed across an empty first chunk', () => {
    // A streaming TextDecoder yields '' when a transport chunk ends inside a
    // multi-byte sequence, and the BOM is three bytes. Disarming on that empty
    // push lets the BOM join the first field name, which is then unknown and
    // dropped — the frame arrives with no data at all.
    const parser = new SseFrameParser();
    const frames = [...parser.push(''), ...parser.push('\uFEFFdata: hello\n\n')];
    expect(frames).toEqual([{ data: 'hello' }]);
  });

  it('delivers an event of exactly the character cap', () => {
    const parser = new SseFrameParser();
    // 'data: ' (6) + body + '\n' (1) + blank line (1): body = cap - 8.
    const body = 'a'.repeat(MAX_EVENT_CHARS - 8);
    expect(parser.push(`data: ${body}\n\n`)).toEqual([{ data: body }]);
  });

  it('counts the line endings against the character cap', () => {
    const body = 'a'.repeat(MAX_EVENT_CHARS - 6);
    expect(new SseFrameParser().push(`data: ${body}\n\ndata: 1\n\n`)).toEqual([
      OVERSIZED,
      { data: '1' },
    ]);
  });

  it('returns the oversized marker after the events before it', () => {
    const giant = `data: ${'a'.repeat(MAX_EVENT_CHARS)}\n\n`;
    expect(new SseFrameParser().push(`data: 1\n\n${giant}data: 2\n\n`)).toEqual([
      { data: '1' },
      OVERSIZED,
      { data: '2' },
    ]);
  });

  it('skips one event past the cap whole, reports it once, and resumes', () => {
    const skips: number[] = [];
    const parser = countingParser(skips);
    const giant = `id: skip\ndata: ${'a'.repeat(MAX_EVENT_CHARS + 64)}\n\n`;
    const kept = 'id: keep\ndata: 1\n\n';
    const frames: ParsedSseFrame[] = [];
    // Feed in 64 KiB chunks the way a transport would, so the skip spans
    // several pushes and its blank line arrives mid-chunk.
    for (let index = 0; index < giant.length; index += 65_536) {
      frames.push(...parser.push(giant.slice(index, index + 65_536)));
    }
    expect(skips).toEqual([1]);
    expect(frames).toEqual([]);
    frames.push(...parser.push(kept));
    // The skipped event's id produced nothing; the next event parses whole.
    expect(frames).toEqual([{ id: 'keep', data: '1' }]);
  });

  it('skips past a blank line spelled CR LF CR LF', () => {
    const skips: number[] = [];
    const parser = countingParser(skips);
    const giant = `data: ${'a'.repeat(MAX_EVENT_CHARS + 64)}\r\n\r\n`;
    const frames = [
      ...parser.push(`${giant}id: keep\ndata: 1\n\n`.slice(0, 65_536)),
      ...parser.push(`${giant}id: keep\ndata: 1\n\n`.slice(65_536)),
    ];
    expect(skips).toEqual([1]);
    expect(frames).toEqual([{ id: 'keep', data: '1' }]);
  });

  it('skips past a blank line spelled CR CR', () => {
    const skips: number[] = [];
    const parser = countingParser(skips);
    const giant = `data: ${'a'.repeat(MAX_EVENT_CHARS + 64)}\r\r`;
    const frames = [
      ...parser.push(`${giant}data: 1\n\n`.slice(0, 65_536)),
      ...parser.push(`${giant}data: 1\n\n`.slice(65_536)),
    ];
    expect(skips).toEqual([1]);
    expect(frames).toEqual([{ data: '1' }]);
  });

  it('closes the skip over a content-line CR that ends a chunk', () => {
    const skips: number[] = [];
    const parser = countingParser(skips);
    // The giant's trailing blank line is split so a CR sits at a chunk end.
    const first = `data: ${'a'.repeat(MAX_EVENT_CHARS + 64)}\r`;
    const second = '\n\ndata: 1\n\n';
    expect(parser.push(first.slice(0, 65_536))).toEqual([]);
    expect(parser.push(first.slice(65_536))).toEqual([]);
    expect(skips).toEqual([1]);
    expect(parser.push(second)).toEqual([{ data: '1' }]);
  });

  it('closes the skip over an empty-line CR that ends a chunk', () => {
    const skips: number[] = [];
    const parser = countingParser(skips);
    // The blank line's first CR lands at a chunk end; the LF decides it.
    const first = `data: ${'a'.repeat(MAX_EVENT_CHARS + 64)}\n`;
    const second = '\r';
    const third = '\ndata: 1\n\n';
    expect(parser.push(first.slice(0, 65_536))).toEqual([]);
    expect(parser.push(first.slice(65_536))).toEqual([]);
    expect(skips).toEqual([1]);
    expect(parser.push(second)).toEqual([]);
    expect(parser.push(third)).toEqual([{ data: '1' }]);
  });

  it('keeps skipping while the blank line never arrives and drops field lines', () => {
    const skips: number[] = [];
    const parser = countingParser(skips);
    const giant = `id: skip\nevent: note\ndata: ${'a'.repeat(MAX_EVENT_CHARS + 64)}`;
    for (let index = 0; index < giant.length; index += 65_536) {
      expect(parser.push(giant.slice(index, index + 65_536))).toEqual([]);
    }
    expect(skips).toEqual([1]);
    // A field line inside the skipped span is dropped too, and its id is not
    // kept: the next event parses without inheriting anything from it.
    expect(parser.push('id: late\ndata: 1\n\ndata: 2\n\n')).toEqual([{ data: '2' }]);
  });

  it('keeps the searched position across chunks: 9.9 MB in 1 KB chunks stays fast', () => {
    // Scanning the whole buffer again for each chunk costs quadratic time —
    // over six seconds for this input — and would breach the bound.
    const body = 'x'.repeat(Math.floor(9.9 * 1024 * 1024));
    const source = `data: ${body}\n\n`;
    const parser = new SseFrameParser();
    const started = performance.now();
    const frames: unknown[] = [];
    for (let index = 0; index < source.length; index += 1_024) {
      frames.push(...parser.push(source.slice(index, index + 1_024)));
    }
    const elapsed = performance.now() - started;
    expect(frames).toEqual([{ data: body }]);
    expect(elapsed).toBeLessThan(2_000);
  });

  it('returns the events around an oversized one in the same chunk', () => {
    const skips: number[] = [];
    const parser = countingParser(skips);
    const giant = `data: ${'a'.repeat(MAX_EVENT_CHARS)}\nid: 9\n\n`;
    expect(parser.push(`data: 1\n\n${giant}data: 3\n\n`)).toEqual([{ data: '1' }, { data: '3' }]);
    expect(skips).toEqual([1]);
  });

  it('does not count the next events toward the size of one', () => {
    const skips: number[] = [];
    const parser = countingParser(skips);
    const count = Math.ceil(MAX_EVENT_CHARS / 1_000) + 10;
    expect(parser.push(`data: ${'a'.repeat(1_000)}\n\n`.repeat(count))).toHaveLength(count);
    expect(skips).toEqual([]);
  });

  it('reads a CR LF split between chunks as one line ending', () => {
    const parser = new SseFrameParser();
    expect(parser.push('data: 1\r')).toEqual([]);
    expect(parser.push('\ndata: 2\r')).toEqual([]);
    expect(parser.push('\n\r')).toEqual([{ data: '1\n2' }]);
    expect(parser.push('\ndata: 3\n\n')).toEqual([{ data: '3' }]);
  });
});
