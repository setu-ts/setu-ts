/**
 * Minimal WHATWG event-stream parser for spec-shaped assertions.
 *
 * Pure and dependency-free. Splits on `/\r\n|\n|\r/` and drops the final
 * incomplete piece; a blank line dispatches an event when data is non-empty;
 * `event`, `data` and `id` lines are processed (an `id:` containing a NUL is
 * ignored); comment lines start with `:`; each value has one leading space
 * stripped.
 *
 * @module
 */

/** An event parsed from an SSE byte stream. */
export interface ParsedEvent {
  /** Event type (the `event:` value, or `'message'` when none). */
  readonly type: string;
  /** Data payload (the `data:` lines concatenated with `\n`). */
  readonly data: string;
  /** The last-event-id set by the most recent `id:` line. */
  readonly lastEventId: string;
}

/**
 * Parses raw SSE bytes (as text) into the events dispatched for it.
 *
 * A frame whose final event has no terminating blank line is incomplete and
 * is not dispatched. An `id:` line whose value contains a NUL is ignored.
 *
 * @param text - The raw SSE text
 * @returns The dispatched events, in order
 */
export function parseEventStream(text: string): ParsedEvent[] {
  const lines = text.split(/\r\n|\n|\r/);
  // The final piece is incomplete — it carries no blank line and must not
  // dispatch an event even if it looks like one.
  lines.pop();

  const events: ParsedEvent[] = [];
  let type = 'message';
  const dataLines: string[] = [];
  let lastEventId = '';

  for (const line of lines) {
    if (line === '') {
      if (dataLines.length > 0) {
        // An empty event type dispatches as `message`, as a browser does.
        events.push({
          type: type === '' ? 'message' : type,
          data: dataLines.join('\n'),
          lastEventId,
        });
        dataLines.length = 0;
      }
      // The event type resets after every blank line, dispatched or not.
      type = 'message';
      continue;
    }
    if (line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    switch (field) {
      case 'event':
        type = value;
        break;
      case 'data':
        dataLines.push(value);
        break;
      case 'id':
        if (!value.includes('\0')) lastEventId = value;
        break;
      default:
        break;
    }
  }
  return events;
}
