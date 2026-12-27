/**
 * View decorators — `@Render(Component)` attaches a view component to a
 * route, so the handler answers HTML rendered from its returned props bag
 * instead of JSON.
 *
 * The component is named BY REFERENCE: it is a function the application
 * already has, so there is no view resolver, no views directory and no
 * filesystem lookup — which is what makes the capability Workers-portable by
 * construction. The decorator is method-position only: a class-level render
 * has no meaning, because each handler returns its own props bag.
 *
 * This package resolves `CAPABILITIES.VIEW` and calls the engine behind it;
 * it deliberately imports no rendering runtime, and `Component<P>` is
 * structural, so a plain `(props) => string` function type-checks exactly
 * like a JSX component.
 *
 * @module
 * @since 0.6.0
 */
import '../metadata/symbol-metadata.ts';

import { optionChecks } from '@setu-ts/common';
import type { Component, HandlerResult } from '@setu-ts/common';

import { methodDecorator } from '../metadata/context-bridge.ts';
import type { MetadataStore } from '../metadata/metadata-store.ts';

const checks = optionChecks('decorator-plugin');

/**
 * The decorator `Render(Component)` returns: assignable to a handler whose
 * return is the component's props bag, sync or async, with any parameter
 * list. A handler returning the WRONG shape fails compilation naming the
 * mismatch, where a string-based view name is checked against nothing.
 *
 * @typeParam P - The decorated component's props bag
 * @since 0.6.0
 */
export type RenderDecorator<P> = (
  value: (...args: never[]) => P | HandlerResult | Promise<P | HandlerResult>,
  context: ClassMethodDecoratorContext,
) => void;

/**
 * A handler may also return a `HandlerResult` from `ctx.response` — a
 * redirect, most usefully — instead of the props bag. That is what makes
 * POST-redirect-GET expressible on a rendered route: a form handler returns
 * the props to re-render itself with errors, or `ctx.response.redirect(...)`
 * once the submission is accepted. `HandlerResult` is branded
 * (`__handlerResult: true`), so widening the union costs nothing: a props bag
 * of the wrong shape is still a compile error.
 *
 * **A zero-argument component gives `P` no inference site**, so it widens to
 * `unknown` and any handler return is accepted — `@Render(() => '<p>x</p>')`
 * beside a handler returning an unrelated bag type-checks. The consequence is
 * benign rather than unsafe: the component ignores props, so the page renders
 * correctly and the handler has merely computed something nobody reads. It is
 * recorded rather than fixed because narrowing it would reject the legitimate
 * static-page component this case describes.
 *
 * Marks a handler as a rendered route: the method returns the component's
 * props bag, and the framework answers with the component rendered to HTML
 * (`text/html; charset=utf-8`), never JSON.
 *
 * Whether an engine exists is checked once at `register()`; the engine itself
 * is resolved per request, through the same `resolveViewEngine` lookup
 * `renderView` uses (the registry's `CAPABILITIES.VIEW`, else the DI
 * container's).
 * An engine that cannot be built from the root container (a request-scoped
 * provider, a throwing constructor) fails the start with its own error, since
 * `register()` resolves it once when the first `@Render` route is registered;
 * one waiting for a later plugin's dependency is built once the DI container
 * closes, still during startup.
 * A rendered route in an application that registers no provider
 * FAILS at `register()`, naming the controller, the handler and both remedies —
 * a silently wrong content type (JSON where the author asked for HTML) is worse
 * than a startup refusal. The check is per route, so an application with no
 * rendered route needs no view plugin.
 *
 * A FIXED status or header alongside a rendered body is declared with
 * `@HttpCode` / `@ResponseHeader`, which write to the response builder before
 * the handler runs, so the rendered HTML lands on a builder already carrying
 * them. A COMPUTED one goes through `@Params(Ctx())`. Either way the return value
 * IS
 * the props bag, so it cannot also carry a status — which is why `@Render`
 * grows no `status` argument of its own: that would be a third way to say what
 * two existing ones already say.
 *
 * @typeParam P - The component's props bag
 * @param component - The view component to render the handler's props with
 * @returns A method decorator checking the handler's return against `P`
 * @example
 * ```typescript
 * @Controller('/pages')
 * class PagesController {
 *   @Render(UserList)
 *   @Get('/')
 *   list(): { readonly users: readonly string[] } {
 *     return { users: ['ada', 'grace'] };
 *   }
 * }
 * ```
 * @since 0.6.0
 */
export function Render<P>(component: Component<P>): RenderDecorator<P> {
  checks.required.func('component', component);
  // `methodDecorator` returns `(value: unknown, context) => void`, which is
  // assignable to `RenderDecorator<P>` with no cast: the narrowed `value`
  // parameter is what adds the props checking `SetuMethodDecorator`'s
  // `unknown` cannot do.
  return methodDecorator((store: MetadataStore, target, handler) => {
    store.mutateMethod(target, handler, (meta) => {
      // One component per handler, replace-scalar like every other scalar
      // metadata field. Decorators apply BOTTOM-UP, so when a handler carries
      // two the TOPMOST one wins — "last to apply" reads the other way round
      // to someone scanning the source, which is why it is spelled out here
      // and pinned by a test rather than left to the word "last".
      meta.view = component as Component<unknown>;
    });
  });
}
