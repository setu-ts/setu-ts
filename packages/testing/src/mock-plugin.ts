import { optionChecks } from '@setu-ts/common';
import type { IPlugin, IPluginContext } from '@setu-ts/common';

import { requireService } from './service-value.ts';

const checks = optionChecks('testing');

/**
 * Options for {@linkcode createMockPlugin}.
 *
 * @since 0.1.0
 */
export interface MockPluginOptions {
  /** Plugin name (also used as the capability token when `provides` is absent). */
  name: string;
  /** The mock service object to register. */
  service: object;
  /**
   * Capability token this plugin provides. Defaults to `name`.
   * Override when the plugin name differs from the capability token.
   */
  provides?: string;
  /**
   * Registration priority; passed through to the kernel resolver.
   * Omitted when not needed (the returned plugin omits `priority` too).
   */
  priority?: number;
  /**
   * Additional registration callback invoked during `register(ctx)`.
   * Useful for registering middleware, routes, or lifecycle hooks
   * alongside the mock service.
   */
  register?: (ctx: IPluginContext) => void | Promise<void>;
}

/**
 * Creates an `IPlugin` that registers a mock service under a capability token.
 *
 * Collapses the boilerplate of writing a one-line plugin literal
 * (`{ name, provides: [...], register(ctx) { ctx.services.register(...) } }`)
 * into a single call. The plugin uses `options.name` as the default capability
 * token (overridable via `options.provides`).
 *
 * @example
 * ```typescript
 * import { createMockPlugin } from '@setu-ts/testing';
 * import { CAPABILITIES } from '@setu-ts/common';
 *
 * const mockDb = createMockPlugin({
 *   name: 'database',
 *   service: { query: () => [], connect: () => {} },
 * });
 *
 * // Consumed as ctx.services.get<Idb>(CAPABILITIES.DATABASE);
 * ```
 *
 * **This PROVIDES a capability; it cannot REPLACE one.** The returned plugin
 * declares the token in `provides`, which is what lets a dependent plugin's
 * `dependencies` check pass — and which the kernel refuses when a real plugin
 * already declares it (`Capability 'database' is provided by both 'database'
 * and 'database-mock'`), before any plugin runs. Use it in an application that
 * does not register the real plugin. To substitute a double into one that does,
 * use `overrideCapability(token, service)`.
 *
 * @param options - Mock plugin configuration
 * @returns An `IPlugin` that registers the mock service
 * @since 0.1.0
 */
export function createMockPlugin(options: MockPluginOptions): IPlugin {
  checks.required.object('options', options);
  const name = checks.required.text('name', options.name);
  const provides = checks.text('provides', options.provides) ?? name;
  const priority = checks.number('priority', options.priority);
  checks.func('register', options.register);
  requireService(options.service);
  const pluginParts: IPlugin = {
    name,
    version: '0.1.0',
    provides: [provides],
    async register(ctx: IPluginContext): Promise<void> {
      ctx.services.register(provides, options.service);
      if (options.register) {
        await options.register(ctx);
      }
    },
  };

  // `priority` is set only when supplied: `exactOptionalPropertyTypes` forbids
  // assigning `undefined` to an optional property.
  if (priority !== undefined) {
    return { ...pluginParts, priority };
  }

  return pluginParts;
}
