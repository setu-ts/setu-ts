/** The wrapper behind `ctx.logger` and every line the kernel writes itself. */
import process from 'node:process';
import { describe, expect, it } from 'vitest';
import type { ILogger, LogLevel, LogMetadata } from '@setu-ts/common';
import { guardLogger } from '../../src/services/guarded-logger.ts';

const LEVELS: readonly LogLevel[] = ['fatal', 'error', 'warn', 'info', 'debug', 'trace'];

/** Runs `work` and returns the rejections nothing handled meanwhile. */
async function unhandledDuring(work: () => void): Promise<unknown[]> {
  const unhandled: unknown[] = [];
  const record = (reason: unknown): void => void unhandled.push(reason);
  process.on('unhandledRejection', record);
  try {
    work();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    process.off('unhandledRejection', record);
  }
  return unhandled;
}

/** A logger whose six methods are one plain function, so no spy handles a promise. */
function loggerOf(
  method: (level: LogLevel, args: readonly unknown[]) => unknown,
  child: (bindings: LogMetadata) => unknown = () => ({}),
): ILogger {
  const at =
    (level: LogLevel) =>
    (...args: readonly unknown[]): unknown =>
      method(level, args);
  return {
    level: 'debug',
    ...Object.fromEntries(LEVELS.map((level) => [level, at(level)])),
    child,
  } as unknown as ILogger;
}

describe('guardLogger', () => {
  it('passes each call on at once, with the arguments exactly as given', () => {
    const calls: unknown[] = [];
    const guarded = guardLogger(loggerOf((level, args) => calls.push([level, args])));
    const metadata = { id: 1 };
    for (const level of LEVELS) {
      guarded[level]('alone');
      guarded[level]('with', metadata);
    }
    expect(calls).toEqual(
      LEVELS.flatMap((level) => [
        [level, ['alone']],
        [level, ['with', metadata]],
      ]),
    );
    expect((calls[1] as [string, unknown[]])[1][1]).toBe(metadata);
  });

  it('calls a method on its own logger, and finds one replaced later', () => {
    class Counting {
      #lines = 0;
      readonly level = 'warn';
      get lines(): number {
        return this.#lines;
      }
      info(): void {
        this.#lines++;
      }
    }
    const logger = new Counting();
    const guarded = guardLogger(logger as unknown as ILogger);
    const { info } = guarded;
    info('taken off the wrapper');
    expect(logger.lines).toBe(1);
    let replaced = 0;
    logger.info = () => void replaced++;
    guarded.info('after the swap');
    expect([logger.lines, replaced]).toEqual([1, 1]);
    // `Counting` has no `fatal` at all.
    expect(() => guarded.fatal('missing')).not.toThrow();
  });

  it.each(LEVELS)('contains a %s that throws and one that rejects', async (level) => {
    let calls = 0;
    const throwing = guardLogger(
      loggerOf(() => {
        calls++;
        throw new Error('sink');
      }),
    );
    expect(() => throwing[level]('line')).not.toThrow();
    const rejecting = guardLogger(
      loggerOf(() => {
        calls++;
        return Promise.reject(new Error('sink'));
      }),
    );
    expect(await unhandledDuring(() => rejecting[level]('line'))).toEqual([]);
    expect(calls).toBe(2);
  });

  it('contains a returned value whose `then` throws', () => {
    const returned = {
      get then(): never {
        throw new Error('returned');
      },
    };
    expect(() => guardLogger(loggerOf(() => returned)).info('line')).not.toThrow();
  });

  it('guards a child, with the bindings passed on', async () => {
    const seen: unknown[] = [];
    const child = loggerOf(() => Promise.reject(new Error('child sink')));
    const parent = loggerOf(
      () => {},
      (bindings) => {
        seen.push(bindings);
        return child;
      },
    );
    const guarded = guardLogger(parent).child({ requestId: 'r1' });
    expect(seen).toEqual([{ requestId: 'r1' }]);
    expect(guarded).toBe(guardLogger(child));
    expect(await unhandledDuring(() => guarded.info('line'))).toEqual([]);
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('no child');
      },
    ],
    ['rejects', () => Promise.reject(new Error('no child'))],
    ['resolves a logger', () => Promise.resolve(loggerOf(() => {}))],
    ['answers nothing', () => undefined],
  ])('keeps the parent when child() %s', async (_label, child) => {
    const lines: unknown[] = [];
    const guarded = guardLogger(loggerOf((_level, args) => lines.push(args), child));
    let answered: ILogger | undefined;
    const unhandled = await unhandledDuring(() => {
      answered = guarded.child({ a: 1 });
      answered.info('kept');
    });
    expect(unhandled).toEqual([]);
    expect(answered).toBe(guarded);
    expect(lines).toEqual([['kept']]);
  });

  it("reads the logger's level each time, and answers info when that throws", () => {
    const logger = { ...loggerOf(() => {}), level: 'warn' as LogLevel };
    const guarded = guardLogger(logger);
    expect(guarded.level).toBe('warn');
    logger.level = 'trace';
    expect(guarded.level).toBe('trace');
    const broken = Object.defineProperty({}, 'level', {
      get() {
        throw new Error('no level');
      },
    }) as ILogger;
    expect(guardLogger(broken).level).toBe('info');
  });

  it('makes one wrapper per logger and never wraps a wrapper', () => {
    const logger = loggerOf(() => {});
    const guarded = guardLogger(logger);
    expect(guarded).not.toBe(logger);
    expect(guardLogger(logger)).toBe(guarded);
    expect(guardLogger(guarded)).toBe(guarded);
    expect(guardLogger(loggerOf(() => {}))).not.toBe(guarded);
  });

  it('accepts a function as a logger, and hands back a value that cannot be one', () => {
    let lines = 0;
    const callable = Object.assign(() => {}, { info: () => void lines++ });
    guardLogger(callable as unknown as ILogger).info('line');
    expect(lines).toBe(1);
    for (const value of [undefined, null, 'console', 1]) {
      expect(guardLogger(value as unknown as ILogger)).toBe(value);
    }
  });
});
