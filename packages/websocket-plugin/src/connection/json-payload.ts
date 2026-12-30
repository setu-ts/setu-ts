/** Serializes a JSON payload before sending it as a text frame. */
export function stringifyPayload(payload: unknown): string {
  const text = JSON.stringify(payload);
  if (text === undefined) throw new TypeError('WebSocket payload must serialize to JSON.');
  return text;
}
