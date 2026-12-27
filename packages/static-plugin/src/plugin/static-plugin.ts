/**
 * Static file serving plugin.
 *
 * @module
 */

import type { IPlugin, IPluginContext } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import type { StaticPluginOptions } from '../interfaces/index.ts';
import { readStaticOptions } from '../handler/static-handler.ts';
import { StaticFilesService } from '../services/static-files-service.ts';
import { VERSION } from '../version.ts';

/**
 * Creates a StaticPlugin that serves static files from a configured root directory.
 *
 * @param options - Plugin options
 * @returns A plugin configuration
 * @since 0.1.0
 */
export function StaticPlugin(options: StaticPluginOptions): IPlugin {
  const config = readStaticOptions(options);
  return {
    name: 'static-plugin',
    version: VERSION,
    provides: [CAPABILITIES.STATIC_FILES],
    optionalDependencies: [CAPABILITIES.LOGGER],
    register(ctx: IPluginContext): void {
      const { root, urlPrefix: normalizedPrefix } = config;
      const fs = ctx.runtime.fs;
      const service = new StaticFilesService(
        { ...config, ...(fs === undefined ? {} : { fs }) } as StaticPluginOptions,
        ctx.logger,
      );
      ctx.services.register(CAPABILITIES.STATIC_FILES, service);

      if (fs === undefined) {
        // No fs on Workers: keep the condition in data and register no route.
        // determineStatusCode withdraws every non-up replica from /ready.
        // eslint-disable-next-line require-await
        ctx.health.register('static-files', async () => ({
          status: 'up' as const,
          data: { fs: false, detail: 'no file system on this runtime' },
        }));
        return;
      }

      // Mount on both GET and HEAD with exact prefix match.
      // Use prefix/* pattern so /assets/* matches /assets/test.txt but NOT
      // /assetstest.txt (prefix-adjacent). For root prefix, use /*.
      const routePattern = normalizedPrefix === '/' ? '/*' : `${normalizedPrefix}/*`;
      ctx.router.get(routePattern, (request) => service.serve(request));
      ctx.router.head(routePattern, (request) => service.serve(request));

      // Register health indicator
      ctx.health.register('static-files', async () => {
        try {
          const stat = await fs.stat(root);
          if (stat.isDirectory) {
            return { status: 'up' as const };
          }
          return { status: 'down' as const, detail: 'root is not a directory' };
        } catch (error) {
          return { status: 'down' as const, detail: String(error) };
        }
      });
    },
  };
}
