/**
 * ViewPlugin — registers an {@linkcode IViewEngine} under
 * `CAPABILITIES.VIEW`, so a handler can answer with HTML it did not
 * concatenate by hand: `@Render(Component)` in the decorator plugin and the
 * free `renderView` function both resolve this same registration.
 *
 * Rendering is stateless and touches no backend, so there is nothing to probe
 * and nothing to release: the `view` health indicator reports the selected
 * engine and is always `up` (M90b's rule — a probe must not fabricate
 * reachability it cannot observe), and the plugin declares no `onClose`.
 * Declaring no `dependencies` and no `optionalDependencies` is deliberate:
 * the plugin renders pure functions, needs no metadata store, and registers
 * under a token nothing depends back on — so the decorator plugin's
 * `optionalDependencies` edge (decorator → view) cannot form a cycle.
 *
 * @module
 * @since 0.6.0
 */
import type { IPlugin, IPluginContext, IViewEngine } from '@setu-ts/common';
import { CAPABILITIES, optionChecks } from '@setu-ts/common';

import { ViewEngine } from '../engines/view-engine.ts';

import type { ViewPluginOptions } from './options.ts';
import { VERSION } from '../version.ts';

/** Plugin name — matches the package name without the scope. */
const PLUGIN_NAME = 'view-plugin';

const checks = optionChecks('view-plugin');

/** Every name {@linkcode ViewPluginOptions.engine} accepts. */
const ENGINES = ['hono-jsx', 'hono-html', 'custom'] as const;

/**
 * Creates the ViewPlugin.
 *
 * The plugin registers one engine under `CAPABILITIES.VIEW` and a `view`
 * health indicator reporting the selected engine. `@Render` resolves the view
 * engine at startup when a rendered route exists (once the DI container closes,
 * for one waiting on a later plugin's dependency), so an engine that cannot be
 * built fails the start (the `optionalDependencies` edge on
 * `DecoratorPlugin` is what makes that a contract rather than priority luck);
 * the engine itself is resolved on every request through `resolveViewEngine`
 * (`@setu-ts/common`), the same lookup `renderView` uses — both entry points
 * honor the same configured engine.
 *
 * @param options - Engine selection; omit for the default `'hono-jsx'` arm
 * @returns The plugin instance
 * @throws {TypeError} When `engine` is not one of `'hono-jsx'`, `'hono-html'`
 *   or `'custom'`, or when `engine` is `'custom'` and `view.render` is not a
 *   function; refused when `ViewPlugin()` is called
 * @example
 * ```typescript
 * import { createApplication } from '@setu-ts/kernel';
 * import { RuntimePlugin } from '@setu-ts/runtime';
 * import { ViewPlugin } from '@setu-ts/view-plugin';
 *
 * const app = createApplication({
 *   plugins: [RuntimePlugin(), ViewPlugin()], // or ViewPlugin({ engine: 'hono-html' })
 * });
 * ```
 * @since 0.6.0
 */
export function ViewPlugin(options: ViewPluginOptions = {}): IPlugin {
  options = checks.required.object('options', options);
  // `'hono-jsx'` and `'hono-html'` name the AUTHORING mode, not a rendering
  // strategy — both return values funnel through the same normalization, so
  // both get the same engine. The selected mode is reported by the health
  // indicator; see ViewPluginOptions for why it is still declared.
  const engineName = checks.oneOf('engine', options.engine, ENGINES) ?? 'hono-jsx';
  let engine: IViewEngine;
  if (options.engine === 'custom') {
    // The supplied engine is registered as it is, and `render` is called on
    // it, so a method that reads `this` keeps working.
    checks.required.func('view.render', options.view?.render);
    engine = options.view;
  } else {
    engine = new ViewEngine();
  }
  return {
    name: PLUGIN_NAME,
    version: VERSION,
    provides: [CAPABILITIES.VIEW],
    register(ctx: IPluginContext): void {
      ctx.services.register(CAPABILITIES.VIEW, engine);
      // Reporting the selected engine is a real fact; an invented round trip
      // would be the opposite (M90b).
      ctx.health.register('view', () =>
        Promise.resolve({ status: 'up' as const, data: { engine: engineName } }),
      );
    },
  };
}
