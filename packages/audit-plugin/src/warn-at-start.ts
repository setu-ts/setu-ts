/**
 * The one way this plugin warns while the application starts.
 *
 * @module
 */
import type { IPluginContext } from '@setu-ts/common';
import { observeCallback } from '@setu-ts/common';

const LOG_PRIORITY = { trace: 0, debug: 1, info: 2, warn: 3, error: 4, fatal: 5 } as const;

/** Warns through the registered logger, or `reportError` when it drops warnings or is absent. */
export function warnAtStart(ctx: IPluginContext, msg: string): void {
  observeCallback(
    () => {
      const logger = ctx.logger;
      const dropped = logger?.level !== undefined && LOG_PRIORITY[logger.level] > LOG_PRIORITY.warn;
      if (logger === undefined || (dropped && ctx.runtime.reportError !== undefined)) {
        return ctx.runtime.reportError?.({ level: 'warn', msg });
      }
      return logger.warn(msg);
    },
    () => undefined,
  );
}
