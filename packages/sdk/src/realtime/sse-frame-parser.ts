/**
 * Incremental parser for the Server-Sent Events wire format.
 *
 * This is an internal seam. The public SSE client feeds decoded fetch chunks
 * into it and owns JSON parsing, callbacks, and reconnect policy.
 *
 * @module
 */

/** The largest character count one event may hold before it is skipped. */
export const MAX_EVENT_CHARS: number = 10 * 1024 * 1024;

/** Stands in the returned frames where an event was larger than the limit. */
export const OVERSIZED = 'oversized';

/** One complete SSE record parsed at a blank-line boundary. */
export interface ParsedSseFrame {
  /** The event identifier when the record supplied one. */
  readonly id?: string;
  /** The event name when the record supplied one. */
  readonly event?: string;
  /** The joined raw data lines when the record supplied data. */
  readonly data?: string;
  /** The reconnection delay advertised by the server. */
  readonly retry?: number;
}

/**
 * Parses decoded chunks without assuming frame or UTF-8 boundaries align with
 * transport chunks. `TextDecoder` streaming belongs to the caller because it
 * owns the byte stream; this class receives decoded text only.
 *
 * One event, meaning every line since the last blank line and an unfinished
 * one, may hold at most {@linkcode MAX_EVENT_CHARS} characters. A larger one is
 * dropped up to its blank line, nothing of it is kept, and {@linkcode OVERSIZED}
 * takes its place once. Each character is searched once, however the text is split.
 */
export class SseFrameParser {
  /** The unfinished line; stays empty while an oversized event is dropped. */
  #line = '';
  /** Whether the unfinished line has any text, also while it is dropped. */
  #lineHasText = false;
  /** Characters of the current event, each line ending counted as one. */
  #eventChars = 0;
  #skipping = false;
  /** Whether the last chunk ended with a CR, so a leading LF belongs to it. */
  #afterCr = false;
  #firstChunk = true;
  #id: string | undefined;
  #event: string | undefined;
  #data: string[] = [];
  #retry: number | undefined;
  #hasField = false;

  /**
   * Feeds one decoded chunk and returns every completed record it contains.
   *
   * @param chunk - Decoded text from a streaming response body.
   * @returns Complete frames in wire order, with {@linkcode OVERSIZED} where
   *   an event was dropped for its size.
   */
  push(chunk: string): readonly (ParsedSseFrame | typeof OVERSIZED)[] {
    // Only a chunk that carried text disarms the BOM strip and settles the CR.
    // A streaming decoder returns '' when a transport chunk ends mid-sequence,
    // and the BOM is three bytes, so clearing unconditionally would let a split
    // BOM through and corrupt the first field name.
    if (chunk === '') return [];
    const text = this.#firstChunk ? stripLeadingBom(chunk) : chunk;
    this.#firstChunk = false;

    const frames: (ParsedSseFrame | typeof OVERSIZED)[] = [];
    let index = this.#afterCr && text.startsWith('\n') ? 1 : 0;
    this.#afterCr = false;
    const lineEnding = /\r\n?|\n/g;
    for (;;) {
      lineEnding.lastIndex = index;
      const match = lineEnding.exec(text);
      this.#appendToLine(text.slice(index, match?.index), frames);
      if (match === null) return frames;
      this.#endLine(frames);
      index = lineEnding.lastIndex;
      this.#afterCr = match[0] === '\r' && index === text.length;
    }
  }

  #appendToLine(piece: string, frames: (ParsedSseFrame | typeof OVERSIZED)[]): void {
    if (piece === '') return;
    this.#lineHasText = true;
    if (this.#skipping) return;
    this.#eventChars += piece.length;
    if (this.#eventChars <= MAX_EVENT_CHARS) {
      this.#line += piece;
      return;
    }
    this.#dropEvent(frames);
  }

  #dropEvent(frames: (ParsedSseFrame | typeof OVERSIZED)[]): void {
    this.#skipping = true;
    this.#line = '';
    this.#resetEvent();
    frames.push(OVERSIZED);
  }

  #endLine(frames: (ParsedSseFrame | typeof OVERSIZED)[]): void {
    if (!this.#lineHasText) {
      if (!this.#skipping) this.#dispatch(frames);
      this.#skipping = false;
      this.#eventChars = 0;
      return;
    }
    this.#lineHasText = false;
    if (this.#skipping) return;
    this.#eventChars++;
    if (this.#eventChars > MAX_EVENT_CHARS) {
      this.#dropEvent(frames);
      return;
    }
    const line = this.#line;
    this.#line = '';
    this.#consumeField(line);
  }

  #consumeField(line: string): void {
    if (line.startsWith(':')) return;

    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const valueStart = colon === -1 ? '' : line.slice(colon + 1);
    const value = valueStart.startsWith(' ') ? valueStart.slice(1) : valueStart;

    switch (field) {
      case 'data':
        this.#data.push(value);
        this.#hasField = true;
        break;
      case 'event':
        this.#event = value;
        this.#hasField = true;
        break;
      case 'id':
        if (!value.includes('\u0000')) {
          this.#id = value;
          this.#hasField = true;
        }
        break;
      case 'retry':
        if (/^\d+$/.test(value) && Number.isSafeInteger(Number(value))) {
          this.#retry = Number(value);
          this.#hasField = true;
        }
        break;
    }
  }

  #dispatch(frames: (ParsedSseFrame | typeof OVERSIZED)[]): void {
    if (!this.#hasField) return;
    const frame: ParsedSseFrame = {
      ...(this.#id === undefined ? {} : { id: this.#id }),
      ...(this.#event === undefined ? {} : { event: this.#event }),
      ...(this.#data.length === 0 ? {} : { data: this.#data.join('\n') }),
      ...(this.#retry === undefined ? {} : { retry: this.#retry }),
    };
    frames.push(frame);
    this.#resetEvent();
  }

  #resetEvent(): void {
    this.#id = undefined;
    this.#event = undefined;
    this.#data = [];
    this.#retry = undefined;
    this.#hasField = false;
  }
}

/** Removes the UTF-8 byte-order mark permitted only at stream start. */
function stripLeadingBom(value: string): string {
  return value.startsWith('\uFEFF') ? value.slice(1) : value;
}
