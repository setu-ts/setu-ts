/**
 * Rendered-value normalization — the one conversion every arm funnels through.
 *
 * Two runtime facts measured against `hono@5.0.6` explain the conversion:
 *
 * 1. `JSXNode.toString()` returns a **Promise** whenever the tree holds an
 *    async component.
 *    Skipping the `await` emits the literal text `[object Promise]` to the
 *    browser for exactly the case the port's `Promise<string>` arm exists to
 *    serve.
 * 2. The awaited value of an async tree is a **boxed `String` object**, not a
 *    primitive — so skipping the `String(...)` hands `IResponse.html(body:
 *    string)` an object, and any consumer testing `typeof x === 'string'`
 *    gets `false` for async renders only.
 *
 * Both awaits are load-bearing and each has its own regression test
 * (`normalize.test.ts`).
 *
 * Not exported from the package barrel: this is the mechanism, not the
 * surface.
 *
 * @module
 * @since 0.6.0
 */
import type { Component } from '@setu-ts/common';
import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';

import { UnresolvedSuspenseError, ViewRenderError } from '../errors.ts';

/**
 * Renders one value that is neither `undefined`, `null` nor a boolean.
 *
 * A list renders its items in order with nothing between them, and an item's
 * text is escaped exactly as it is inside a fragment. A value the rendering
 * runtime already marked as markup (a JSX node, an `html` template result,
 * `raw()`) is never escaped a second time.
 *
 * @param value - The awaited value to render
 * @param component - The component being rendered, for error naming
 * @param inList - Whether the value is a list item, whose text is escaped
 * @param outer - The lists the value is in, to refuse one that contains itself
 * @returns The rendered HTML as a primitive string
 */
async function renderValue(
  value: unknown,
  component: Component<never>,
  inList: boolean,
  outer: readonly unknown[] = [],
): Promise<string> {
  if (Array.isArray(value)) {
    if (outer.includes(value)) {
      throw new ViewRenderError(component, 'returned a list that contains itself.');
    }
    const lists = [...outer, value];
    // Every item is awaited together: awaiting one at a time would leave the
    // rejection of a later item unhandled while an earlier one is pending.
    const parts = await Promise.all(
      value.map(async (item: unknown) => {
        const awaited: unknown = await item;
        return awaited === undefined || rendersNothing(awaited)
          ? ''
          : await renderValue(awaited, component, true, lists);
      }),
    );
    return parts.join('');
  }
  if (!hasText(value)) {
    throw new ViewRenderError(
      component,
      `returned ${typeof value === 'function' ? 'a function' : 'an object'} that has no text of its own. Return markup, text, a list of ` +
        'them, or null to render nothing.',
    );
  }
  const text: unknown = await value.toString();
  // The refusal signal is typed and exact (M92 §1): a sync tree carries no
  // `callbacks` at all, an async tree without `Suspense` carries an empty
  // array, and `html` with an async interpolation carries none — so `length
  // > 0` discriminates a pending `<Suspense>` boundary with no false
  // positive, which is what makes refusing safe.
  // An awaited `html` result keeps them on the value; its text does not.
  const pending = [value, text].some(
    (part) => ((part as HtmlEscapedString).callbacks?.length ?? 0) > 0,
  );
  if (pending) {
    throw new UnresolvedSuspenseError(component);
  }
  const isMarkup = (value as { readonly isEscaped?: unknown }).isEscaped === true;
  return inList && !isMarkup ? String(html`${String(text)}`) : String(text);
}

/** The rendering runtime's own "render nothing" values, besides `undefined`. */
function rendersNothing(value: unknown): boolean {
  return value === null || typeof value === 'boolean';
}

/**
 * Whether a value has a text worth sending. A function answers its source and
 * an object without its own `toString()` answers `[object Object]`; neither is
 * ever what a page meant to show.
 */
function hasText(value: unknown): value is { toString(): unknown } {
  if (typeof value === 'function') return false;
  const toString = (value as { readonly toString?: unknown }).toString;
  return typeof toString === 'function' && toString !== Object.prototype.toString;
}

/**
 * Converts a component's rendered value into a primitive HTML string.
 *
 * Awaits the component's own return (an async component's render genuinely is
 * a promise), answers `''` for the rendering runtime's own "render nothing"
 * values so `cond && <X/>` behaves at the top level exactly as it does nested,
 * awaits the node's `toString()` (a Promise whenever the tree holds an async
 * component), renders a list item by item with its text escaped, refuses a
 * tree holding a pending `<Suspense>` boundary by name
 * (§3.3 — buffered rendering would serve only the fallback), and returns
 * `String(...)` of the result so the answer is always a **primitive** string.
 *
 * @param value - The component's return: a JSX node, an `html` tagged
 *        template result, a string, a list of these, or a promise of any
 * @param component - The component being rendered, for error naming
 * @returns The rendered HTML as a primitive string
 * @throws {ViewRenderError} When the value is `undefined` — a component that
 *         renders nothing returns `null` or `false`, both of which yield an
 *         empty string here — or a function or an object without a text
 * @throws {UnresolvedSuspenseError} When the rendered tree holds a pending
 *         `<Suspense>` boundary
 * @since 0.6.0
 */
export async function normalizeRendered(
  value: unknown,
  component: Component<never>,
): Promise<string> {
  const awaited: unknown = await value;
  if (awaited === undefined) {
    throw new ViewRenderError(
      component,
      'returned undefined. A component that renders nothing returns null or false; `undefined` ' +
        'is almost always a missing `return`, so it is refused rather than served as an empty ' +
        'page.',
    );
  }
  // The rendering runtime's own "render nothing" values, matched here so a
  // top-level return behaves exactly as the same expression does nested.
  // Measured against hono@5.0.6: as a CHILD, false / true / null /
  // undefined / '' all render as nothing while 0 and NaN render their text.
  // Without this, `(p) => p.show && <Banner/>` served the four-character body
  // `false` under a 200 — the whole page being the word "false".
  if (rendersNothing(awaited)) {
    return '';
  }
  return await renderValue(awaited, component, false);
}

/**
 * Invokes a component and funnels its return through
 * {@linkcode normalizeRendered}, wrapping a component that throws —
 * synchronously or by rejecting its returned promise — in a
 * {@linkcode ViewRenderError} carrying the original as `cause`.
 *
 * Both arms are owned here rather than duplicated per engine.
 *
 * @typeParam P - The component's props bag
 * @param component - The component to invoke
 * @param props - The props passed to the component
 * @returns The rendered HTML as a primitive string
 * @throws {ViewRenderError} When the component throws or returns `undefined`
 * @throws {UnresolvedSuspenseError} When the tree holds a pending `<Suspense>`
 *         boundary (passed through unwrapped)
 * @since 0.6.0
 */
export async function renderComponent<P>(component: Component<P>, props: P): Promise<string> {
  let value: unknown;
  try {
    value = component(props);
  } catch (error) {
    throw new ViewRenderError(component, 'threw while rendering', { cause: error });
  }
  try {
    return await normalizeRendered(value, component);
  } catch (error) {
    if (error instanceof ViewRenderError || error instanceof UnresolvedSuspenseError) {
      throw error;
    }
    throw new ViewRenderError(component, 'threw while rendering', { cause: error });
  }
}
