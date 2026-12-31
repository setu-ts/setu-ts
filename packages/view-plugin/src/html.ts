/**
 * The escaping opt-out, re-exported so an application does not import the
 * rendering runtime directly, and the writer for data inside a `<script>`.
 *
 * @module
 * @since 0.6.0
 */
import { describeValueKind } from '@setu-ts/common';
import { raw } from 'hono/html';

export { raw };

/** The characters HTML reads inside a script, and two line ends older scripts refuse. */
const SCRIPT_CHARACTERS = /[<>&\u2028\u2029]/g;

/**
 * Writes a value as JSON for the inside of a `<script>` element.
 *
 * The browser's script reads back exactly the JSON value. Every `<`, `>` and
 * `&` in it is written as a JSON escape, so the data always stays inside the
 * element it was written to.
 *
 * Use it only as the content of a `<script>`, where it is a JavaScript
 * expression or, with `type="application/json"`, the whole content. In an
 * attribute, pass `JSON.stringify(value)` instead and let the view escape it.
 *
 * @param value - Any value `JSON.stringify` can write
 * @returns The JSON text, already marked as safe for the view
 * @throws {TypeError} When the value has no JSON form: `undefined`, a function
 *   or a symbol, a `bigint`, or an object that contains itself; or a member is
 *   named `__proto__`
 * @example
 * ```typescript
 * import { html } from 'hono/html';
 * import { scriptData } from '@setu-ts/view-plugin';
 *
 * export const Page = (props: { readonly cart: readonly string[] }) =>
 *   html`<script>const cart = ${scriptData(props.cart)};</script>`;
 * ```
 * @since 0.15.0
 */
export function scriptData(value: unknown): ReturnType<typeof raw> {
  const json: string | undefined = JSON.stringify(value, (key, member: unknown) => {
    if (key === '__proto__') {
      throw new TypeError(
        "view-plugin: scriptData() cannot write a member named '__proto__', which a script does " +
          'not read back as a member. Leave it out.',
      );
    }
    return member;
  });
  if (json === undefined) {
    throw new TypeError(
      `view-plugin: scriptData() needs a value with a JSON form; received ` +
        `${describeValueKind(value)}.`,
    );
  }
  return raw(
    json.replace(
      SCRIPT_CHARACTERS,
      (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
    ),
  );
}
