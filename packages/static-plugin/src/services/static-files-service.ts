/**
 * Static files service implementation.
 *
 * @module
 */

import type { HandlerResult, ILogger, IRequestContext } from '@setu-ts/common';
import type { IStaticFiles, StaticPluginOptions } from '../interfaces/index.ts';
import { buildStaticHandler, readStaticOptions, refuse } from '../handler/static-handler.ts';

/**
 * Static files service that serves files from a configured root directory.
 *
 * @since 0.1.0
 */
export class StaticFilesService implements IStaticFiles {
  private readonly handler?: ReturnType<typeof buildStaticHandler>;

  /**
   * Creates a new StaticFilesService.
   *
   * @param options - Plugin options including the filesystem
   * @param logger - Told when serving a file fails and when it works again
   */
  constructor(options: StaticPluginOptions, logger?: ILogger) {
    const config = readStaticOptions(options);
    const fs = options.fs;
    if (fs !== undefined) this.handler = buildStaticHandler(fs, config, logger);
  }

  /**
   * Serves the static file addressed by the request context.
   *
   * Delegates to the same handler the plugin mounts on `GET`/`HEAD`, so this
   * entry point and the routes cannot diverge.
   *
   * @param ctx - The request context
   * @returns The handler result for the resolved file
   * @since 0.1.0
   */
  serve(ctx: IRequestContext): Promise<HandlerResult> {
    if (!this.handler) {
      return Promise.resolve(refuse(ctx, 404, 'Not Found'));
    }
    return Promise.resolve(this.handler(ctx));
  }
}
