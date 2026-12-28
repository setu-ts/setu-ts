import process from 'node:process';
import { setImmediate } from 'node:timers/promises';
import { expect, it } from 'vitest';
import type { ILogger, IPlugin, LogMetadata } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';

interface Line {
  readonly level: string;
  readonly message: string;
  readonly metadata?: LogMetadata;
}

/** Registers the supplied logger without changing its methods. */
export function registeredLogger(logger: ILogger): IPlugin {
  return {
    name: 'logger',
    version: '1',
    provides: [CAPABILITIES.LOGGER],
    register(ctx): void {
      ctx.services.register(CAPABILITIES.LOGGER, logger);
    },
  };
}

/** Compares the driven result and attempted lines with a working sink. */
export function containsLoggerFailure(
  name: string,
  drive: (logger: ILogger) => Promise<unknown>,
  expectedLine: string,
): void {
  it.each(['throws', 'rejects'] as const)(`${name} when the logger %s`, async (failure) => {
    const lines: Line[] = [];
    const baseline: Line[] = [];
    function loggerFor(target: Line[], mode: 'works' | 'throws' | 'rejects'): ILogger {
      const write = (level: string): ILogger['info'] => {
        const recordLine = (message: string, metadata?: LogMetadata): void => {
          target.push({ level, message, ...(metadata === undefined ? {} : { metadata }) });
        };
        if (mode === 'rejects')
          return async (message, metadata): Promise<void> => {
            recordLine(message, metadata);
            await Promise.resolve();
            throw new Error('log sink failed');
          };
        return (message, metadata): void => {
          recordLine(message, metadata);
          if (mode === 'throws') throw new Error('log sink failed');
        };
      };
      const logger: ILogger = {
        level: 'trace',
        fatal: write('fatal'),
        error: write('error'),
        warn: write('warn'),
        info: write('info'),
        debug: write('debug'),
        trace: write('trace'),
        child: () => logger,
      };
      return logger;
    }
    const expected = await drive(loggerFor(baseline, 'works'));
    expect(baseline.map((line) => line.message)).toEqual(
      expect.arrayContaining([expect.stringContaining(expectedLine)]),
    );
    const unhandled: unknown[] = [];
    const record = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', record);
    try {
      expect(await drive(loggerFor(lines, failure))).toEqual(expected);
      await setImmediate();
      await setImmediate();
      expect(unhandled).toEqual([]);
      expect(
        lines
          .filter((line) => line.message.includes(expectedLine))
          .map(({ level, message }) => ({ level, message })),
      ).toEqual(
        baseline
          .filter((line) => line.message.includes(expectedLine))
          .map(({ level, message }) => ({ level, message })),
      );
    } finally {
      process.off('unhandledRejection', record);
    }
  });
}
