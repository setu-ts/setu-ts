/**
 * The grammar an attachment's `contentType` holds, read by the one splitter
 * the service that validates it and the providers that map it both call.
 *
 * @module
 */

/** Header-safe type/subtype, without parameters. */
const TYPE_SUBTYPE = /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/;

/** One MIME parameter token (`name=token`, token without separators). */
const TOKEN = /^[A-Za-z0-9._-]+$/;

/** What a `contentType` splits into. */
export interface ContentTypeParts {
  /** The type/subtype before the first parameter. */
  readonly type: string;
  /** The parameters, keyed by their lower-cased name, in the order given. */
  readonly parameters: ReadonlyMap<string, string>;
}

/**
 * Splits a `contentType` into its type/subtype and its parameters: each
 * parameter is `name=token` with tokens made of `[A-Za-z0-9._-]`, and a run
 * of spaces is allowed only directly after a `;`. Parameter names are
 * compared without case, as MIME reads them; a name given twice refuses the
 * whole value rather than keeping one of the two.
 *
 * @param value - The `contentType` to split
 * @returns The parts, or `undefined` when the value does not hold the
 *   grammar — including a type/subtype that is not header-safe, or a
 *   parameter name given twice in any case
 * @since 0.15.0
 */
export function splitContentType(value: string): ContentTypeParts | undefined {
  const separator = value.indexOf(';');
  const type = separator === -1 ? value : value.slice(0, separator);
  if (!TYPE_SUBTYPE.test(type)) return undefined;
  const parameters = new Map<string, string>();
  // Each pass consumes one `; name=token`; `rest` starts at `;` (or is empty)
  // and shrinks by at least the separator every pass, so the loop ends.
  let rest = separator === -1 ? '' : value.slice(separator);
  while (rest !== '') {
    rest = rest.slice(1).replace(/^ +/, '');
    const equals = rest.indexOf('=');
    if (equals < 1) return undefined;
    const name = rest.slice(0, equals).toLowerCase();
    const end = rest.indexOf(';', equals);
    const token = end === -1 ? rest.slice(equals + 1) : rest.slice(equals + 1, end);
    if (!TOKEN.test(name) || !TOKEN.test(token)) return undefined;
    // A duplicate parameter is ambiguous, not last-one-wins: the value is
    // refused here so no caller can read one of the two as the answer.
    if (parameters.has(name)) return undefined;
    parameters.set(name, token);
    rest = end === -1 ? '' : rest.slice(end);
  }
  return { type, parameters };
}
