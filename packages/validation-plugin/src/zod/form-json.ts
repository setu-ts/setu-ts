import { z } from 'zod';
import { withFormJsonMetadata } from '@setu-ts/common';

/**
 * Parses and validates a JSON part of a form body. A string part is parsed with
 * `JSON.parse` and the result validated with `schema`; a non-string part (the
 * same route's `application/json` arm) is validated with `schema` directly. A
 * parse failure is a single `custom` issue, "Expected a JSON value".
 *
 * The returned schema is a `z.preprocess` over `schema` (no union): the
 * preprocess parses a string and passes a non-string through, so a failure of
 * the inner schema reports the inner issue's OWN path and message (a `meta.id`
 * type error stays `meta.id`, not a top-level "Invalid input"), and only a
 * bad-JSON string is reported as the single `custom` issue. The OpenAPI
 * generator documents it as the inner schema natively (a `z.preprocess` over
 * `schema` produces the inner schema through `toJSONSchema`), not the wrapper's
 * string input.
 * @param schema - The schema the parsed (or direct) value is validated with
 * @returns A Zod schema that brands the JSON part
 * @throws {TypeError} When `schema` is not a Zod schema
 * @example formJson(z.object({ id: z.string() }));
 * @since 0.14.0
 */
export function formJson<T extends z.ZodType<unknown, unknown>>(
  schema: T,
): z.ZodType<z.output<T>, unknown> {
  if (typeof schema?.toJSONSchema !== 'function') {
    throw new TypeError('formJson: schema must be a Zod schema');
  }
  const result = z.preprocess((value: unknown, ctx) => {
    if (typeof value !== 'string') return value;
    try {
      return JSON.parse(value);
    } catch {
      // A single `custom` issue, so a bad-JSON string is not a raw
      // `JSON.parse` `SyntaxError` and does not also run the inner schema.
      ctx.addIssue({ code: 'custom', message: 'Expected a JSON value', path: [] });
      return z.NEVER;
    }
  }, schema);
  return withFormJsonMetadata(result, Object.freeze({ schema }));
}
