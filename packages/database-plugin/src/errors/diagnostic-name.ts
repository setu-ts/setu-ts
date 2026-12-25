/**
 * Bounded, single-line rendering for caller-chosen names in diagnostics.
 *
 * Every control character and line separator is escaped, so a stored value
 * cannot start a new log line. Takes `unknown` because a JavaScript caller may forward a JSON value where a
 * field name is typed: a non-string renders as its type rather than throwing
 * (M113g audit round 3, L7).
 */
export function renderDiagnosticName(name: unknown): string {
  if (typeof name !== 'string') return `<${name === null ? 'null' : typeof name}>`;
  // `JSON.stringify` escapes C0 and lone surrogates, not DEL, C1, U+2028 or U+2029.
  const escaped = JSON.stringify(name.slice(0, 64)).replace(
    /[\u007f-\u009f\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  return `${escaped}${name.length > 64 ? '…' : ''}`;
}

/**
 * Renders a row's primary-key value like {@linkcode renderDiagnosticName},
 * turning a number, a bigint, a date and an `ObjectId` into text first.
 */
export function renderKeyValue(value: unknown): string {
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? '<invalid date>' : JSON.stringify(value);
  }
  if (typeof value === 'object' && value !== null && 'toHexString' in value) {
    const { toHexString } = value;
    if (typeof toHexString === 'function') {
      return renderDiagnosticName(toHexString.call(value) as unknown);
    }
  }
  return renderDiagnosticName(value);
}
