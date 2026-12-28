/**
 * ConfigPlugin — registers a type-safe {@linkcode IConfig} under
 * `CAPABILITIES.CONFIG`.
 *
 * Consumes `CAPABILITIES.RUNTIME` and provides `CAPABILITIES.CONFIG`.
 * Registration is async because env files are loaded asynchronously.
 *
 * @module
 */
import type {
  IConfig,
  IConfigDiagnosticsSource,
  IPlugin,
  IPluginContext,
  IRuntimeServices,
} from '@setu-ts/common';
import { CAPABILITIES, PLUGIN_PRIORITY } from '@setu-ts/common';

import {
  compileConfigDiagnosticsPolicy,
  createConfigDiagnosticsSource,
} from '../diagnostics/provenance.ts';
import type { ConfigPluginOptions } from '../options.ts';
import { loadConfig } from '../services/load-config.ts';
import { readConfigOptions } from '../services/read-options.ts';
import { VERSION } from '../version.ts';

/** Plugin name — matches the package name without the scope. */
const PLUGIN_NAME = 'config-plugin';

/**
 * Creates the ConfigPlugin.
 *
 * The plugin depends on the runtime plugin (`CAPABILITIES.RUNTIME`) and
 * registers its {@linkcode IConfig} under `CAPABILITIES.CONFIG` at
 * `PLUGIN_PRIORITY.HIGH` (100) so configuration is available before
 * most other plugins register.
 *
 * Registration may be async because env files are loaded asynchronously
 * through `runtime.fs`.
 *
 * @example
 * ```typescript
 * import { ConfigPlugin } from '@setu-ts/config-plugin';
 * import { z } from 'zod';
 *
 * const AppConfigSchema = z.object({
 *   PORT: z.coerce.number().default(3000),
 *   DATABASE_URL: z.string().url(),
 * });
 *
 * app.register(ConfigPlugin({
 *   envFilePath: ['.env.local', '.env'],
 *   validationSchema: AppConfigSchema,
 *   expandVariables: true,
 * }));
 * ```
 * @param options - Plugin configuration
 * @returns The plugin instance
 * @throws {TypeError} When an option has the wrong type
 * @since 0.1.0
 */
export function ConfigPlugin(options?: ConfigPluginOptions): IPlugin {
  // Every option is read here, before an application exists, and the values
  // read here are the ones `register()` loads with.
  const given = readConfigOptions(options);
  // Compile once, at construction: an invalid diagnostics option refuses
  // before any application exists, never mid-startup.
  const diagnosticsPolicy =
    given.diagnostics === undefined ? null : compileConfigDiagnosticsPolicy(given.diagnostics);

  return {
    name: PLUGIN_NAME,
    version: VERSION,
    dependencies: [CAPABILITIES.RUNTIME],
    provides: [CAPABILITIES.CONFIG, CAPABILITIES.CONFIG_DIAGNOSTICS],
    consumes: [CAPABILITIES.RUNTIME],
    priority: PLUGIN_PRIORITY.HIGH,

    async register(ctx: IPluginContext): Promise<void> {
      const runtime = ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);

      // Delegation, not a second copy: `loadConfig` owns merging, expansion,
      // validation, and the `instance` short-circuit, so a snapshot built
      // before the application starts and one built here are the same code.
      const config = await loadConfig(runtime, given);
      ctx.services.register<IConfig>(CAPABILITIES.CONFIG, config);
      // Always registers a provenance source under the eager token, so the
      // connector can tell "no config plugin" from "present but off".
      // Absent diagnostics is the inert disabled source; an adopted load
      // record keeps each entry's real origin; an opaque injected instance
      // is reported unknown without a single read of it.
      ctx.services.register<IConfigDiagnosticsSource>(
        CAPABILITIES.CONFIG_DIAGNOSTICS,
        createConfigDiagnosticsSource(config, diagnosticsPolicy),
      );
    },
  };
}
