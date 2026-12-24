import { z } from 'zod';
import { withFormJsonMetadata } from '@setu-ts/common';
import { isFormFileShape, PART_ESSENCE, UNSAFE_PART_TYPE } from './form-part.ts';

// The single issue every refused part reports — the same text whichever
// failure it hit, so neither a raw `JSON.parse` `SyntaxError` nor a decoder
// error (nor the part's client-chosen MIME type) reaches the caller.
const JSON_PART_ISSUE = 'Expected a JSON value';

// A part whose MIME essence is JSON: `application/json` or any `+json`
// suffix. Judged with the same rules `formFile` uses — the full claimed type
// must be printable ASCII without a comma (`UNSAFE_PART_TYPE`), and the
// parameter-stripped type must be one `type/subtype` essence (`PART_ESSENCE`)
// — so a comma list or a non-ASCII parameter is refused rather than matched on
// a prefix of it.
function isJsonMime(mimeType: string): boolean {
  // `String.prototype.split` always returns at least one element, so `[0]`
  // cannot be undefined.
  const raw = mimeType.split(';', 1)[0]!.trim();
  if (UNSAFE_PART_TYPE.test(mimeType) || !PART_ESSENCE.test(raw)) return false;
  const essence = raw.toLowerCase();
  return essence === 'application/json' || essence.endsWith('+json');
}

/**
 * Parses and validates a JSON part of a form body. A string part is parsed with
 * `JSON.parse` and the result validated with `schema`. A file part — a value
 * with the parsed `FormFile` shape (`filename`, `mimeType`, `data`) — is a JSON
 * part only when its MIME essence, lower-cased with parameters dropped and
 * checked with the same rules `formFile` uses, is `application/json` or ends in
 * `+json`; its bytes are then decoded as UTF-8 with a fatal decoder (invalid
 * bytes fail instead of becoming U+FFFD inside the text) and parsed like a
 * string part. A file part of any other MIME type fails the same way. Any
 * other non-string value (the same route's `application/json` arm) is validated
 * with `schema` directly. A parse failure is a single `custom` issue,
 * "Expected a JSON value".
 *
 * The returned schema is a `z.preprocess` over `schema` (no union): the
 * preprocess parses a string or a JSON file part and passes anything else
 * through, so a failure of the inner schema reports the inner issue's OWN path
 * and message (a `meta.id` type error stays `meta.id`, not a top-level
 * "Invalid input"), and only a bad part is reported as the single `custom`
 * issue. The OpenAPI generator documents it as the inner schema natively (a
 * `z.preprocess` over `schema` produces the inner schema through `toJSONSchema`),
 * not the wrapper's string input.
 * @param schema - The schema the parsed (or direct) value is validated with
 * @returns A Zod schema that brands the JSON part
 * @throws {TypeError} When `schema` is not a Zod schema
 * @example formJson(z.object({ id: z.string() }));
 * @since 0.14.1
 */
export function formJson<T extends z.ZodType<unknown, unknown>>(
  schema: T,
): z.ZodType<z.output<T>, unknown> {
  if (typeof schema?.toJSONSchema !== 'function') {
    throw new TypeError('formJson: schema must be a Zod schema');
  }
  const result = z.preprocess((value: unknown, ctx) => {
    if (typeof value === 'string') {
      try {
        return JSON.parse(value);
      } catch {
        // A single `custom` issue, so a bad-JSON string is not a raw
        // `JSON.parse` `SyntaxError` and does not also run the inner schema.
        ctx.addIssue({ code: 'custom', message: JSON_PART_ISSUE, path: [] });
        return z.NEVER;
      }
    }
    if (isFormFileShape(value)) {
      if (isJsonMime(value.mimeType)) {
        try {
          return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(value.data));
        } catch {
          // Invalid UTF-8 or invalid JSON: the same single `custom` issue.
          ctx.addIssue({ code: 'custom', message: JSON_PART_ISSUE, path: [] });
          return z.NEVER;
        }
      }
      // A file part of any other MIME type: refused before its bytes are read.
      ctx.addIssue({ code: 'custom', message: JSON_PART_ISSUE, path: [] });
      return z.NEVER;
    }
    return value;
  }, schema);
  return withFormJsonMetadata(result, Object.freeze({ schema }));
}
