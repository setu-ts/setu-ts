import { z } from 'zod';
import { withFormJsonMetadata } from '@setu-ts/common';

// A string that is not valid JSON is marked with this sentinel so the union can
// report a single `custom` issue instead of a raw `JSON.parse` `SyntaxError`.
// The marker PASSES only this sentinel; a non-string (the `application/json` arm)
// never reaches the marker and is validated directly with the inner schema.
const BAD_JSON: unique symbol = Symbol('setu.form-json.bad');

/**
 * Parses and validates a JSON part of a form body. A string part is parsed with
 * `JSON.parse` and the result validated with `schema`; a non-string part (the
 * same route's `application/json` arm) is validated with `schema` directly. A
 * parse failure is a single `custom` issue, "Expected a JSON value".
 *
 * The returned schema is a `z.preprocess` over a `z.union` of a sentinel marker
 * and `schema`, so the handler receives the PARSED object (the preprocess
 * transforms the string), while a bad JSON string is reported by the marker as a
 * single `custom` issue. The OpenAPI generator's `#hook` splice documents it as
 * the inner schema (not the wrapper's string input), in both passes. Because a
 * `z.preprocess` node is NOT a leaf (its union child carries the inner), the
 * splice's `transform(inner)` and the transformer's descent into the union both
 * count the inner, so a single-use inner HOISTS to a component (the part is a
 * `$ref` to it) rather than inlining — a deviation from the plan's "single-use
 * inlines" (which holds for the `formFile` `z.custom` leaf, not for a
 * transforming `z.preprocess`). A reused inner likewise hoists to one component.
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
  // Typed `never` (not `unknown`) so the union's output collapses to
  // `z.output<T>` without a cast: `never | T = T`. The check still PASSES the
  // sentinel at runtime, which is what lets the union succeed for a bad-JSON
  // mark and lets `superRefine` report the single `custom` issue.
  const marker = z.custom<never>((value: unknown) => value === BAD_JSON, {
    message: 'Expected a JSON value',
  });
  const inner = z.union([marker, schema]).superRefine((value: unknown, ctx) => {
    if (value === BAD_JSON) ctx.addIssue({ code: 'custom', message: 'Expected a JSON value' });
  });
  const result = z.preprocess((value: unknown) => {
    if (typeof value !== 'string') return value;
    try {
      return JSON.parse(value);
    } catch {
      return BAD_JSON;
    }
  }, inner);
  return withFormJsonMetadata(result, Object.freeze({ schema }));
}
