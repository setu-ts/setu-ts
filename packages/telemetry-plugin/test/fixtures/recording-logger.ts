/**
 * A logger that keeps every line.
 *
 * @module
 */
import type { ILogger } from '@setu-ts/common';

/** One line the logger was given. */
export interface LoggedLine {
  readonly level: string;
  readonly message: string;
  readonly metadata: Readonly<Record<string, unknown>> | undefined;
}

/** Creates the logger and the list it writes to. */
export function recordingLogger(): { readonly logger: ILogger; readonly lines: LoggedLine[] } {
  const lines: LoggedLine[] = [];
  const at =
    (level: string) =>
    (message: string, metadata?: Record<string, unknown>): void => {
      lines.push({ level, message, metadata });
    };
  const logger = {
    level: 'debug',
    fatal: at('fatal'),
    error: at('error'),
    warn: at('warn'),
    info: at('info'),
    debug: at('debug'),
    trace: at('trace'),
    child: () => logger,
  } as unknown as ILogger;
  return { logger, lines };
}
