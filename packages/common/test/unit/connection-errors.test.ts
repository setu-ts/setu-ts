/**
 * `createConnectionErrorReporter` / `attachConnectionErrorReporter`: the one
 * implementation every Redis-owning package routes its client's `'error'`
 * events through, instead of `ioredis`'s own `console.error` fallback.
 *
 * Imported from the barrel on purpose: a re-export is covered by being loaded,
 * so only a barrel import catches a dropped export (the M56 defect class).
 *
 * @module
 */
import process from 'node:process';
import { describe, expect, it } from 'vitest';
import { attachConnectionErrorReporter, createConnectionErrorReporter } from '../../src/index.ts';
import type {
  ConnectionErrorLogger,
  ConnectionErrorReporter,
  ConnectionErrorReporterOptions,
} from '../../src/index.ts';

interface Entry {
  readonly level: 'warn' | 'info' | 'debug';
  readonly message: string;
  readonly metadata: Readonly<Record<string, unknown>> | undefined;
}

function recordingLogger(): { logger: ConnectionErrorLogger; entries: Entry[] } {
  const entries: Entry[] = [];
  const logger: ConnectionErrorLogger = {
    warn: (message, metadata) => entries.push({ level: 'warn', message, metadata }),
    info: (message, metadata) => entries.push({ level: 'info', message, metadata }),
    debug: (message, metadata) => entries.push({ level: 'debug', message, metadata }),
  };
  return { logger, entries };
}

/** A minimal event emitter recording listeners by event name. */
function fakeEmitter() {
  const listeners = new Map<string, Array<(value: unknown) => void>>();
  return {
    on(event: string, listener: (value: unknown) => void): unknown {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return this;
    },
    emit(event: string, value?: unknown): void {
      for (const listener of listeners.get(event) ?? []) listener(value);
    },
    count(event: string): number {
      return listeners.get(event)?.length ?? 0;
    },
  };
}

/** Runs `work` and returns the rejections nothing handled meanwhile. */
async function unhandledDuring(work: () => void): Promise<unknown[]> {
  const unhandled: unknown[] = [];
  const record = (reason: unknown): void => void unhandled.push(reason);
  process.on('unhandledRejection', record);
  try {
    work();
    await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    process.off('unhandledRejection', record);
  }
  return unhandled;
}

describe('createConnectionErrorReporter', () => {
  it('warns on the first error and names the source', () => {
    const { logger, entries } = recordingLogger();
    const reporter = createConnectionErrorReporter({ source: 'pkg: redis', logger: () => logger });

    reporter.report(new Error('connect ECONNREFUSED 127.0.0.1:6379'));

    expect(entries).toEqual([
      {
        level: 'warn',
        message: 'pkg: redis: connection error: Error: connect ECONNREFUSED 127.0.0.1:6379',
        metadata: { source: 'pkg: redis', error: 'Error: connect ECONNREFUSED 127.0.0.1:6379' },
      },
    ]);
  });

  it('describes an AggregateError by its inner errors, with their classifiers', () => {
    const { logger, entries } = recordingLogger();
    const reporter = createConnectionErrorReporter({ source: 'pkg: redis', logger: () => logger });
    const aggregate = new AggregateError(
      [
        Object.assign(new Error('connect ECONNREFUSED ::1:6379'), { code: 'ECONNREFUSED' }),
        Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), {
          code: 'ECONNREFUSED',
        }),
      ],
      'Reached the max retries per request limit',
    );

    reporter.report(aggregate);

    expect(entries).toHaveLength(1);
    expect(entries[0].level).toBe('warn');
    expect(entries[0].message).toContain('connect ECONNREFUSED ::1:6379');
    expect(entries[0].message).toContain('connect ECONNREFUSED 127.0.0.1:6379');
    expect(entries[0].message).toContain('code=ECONNREFUSED');
    expect(entries[0].metadata?.['error']).toEqual(expect.stringContaining('code=ECONNREFUSED'));
    expect(entries[0].metadata?.['error']).toEqual(
      expect.stringContaining('connect ECONNREFUSED ::1:6379'),
    );
  });

  it('logs a repeat of the same aggregate at debug with the repeat count', () => {
    const { logger, entries } = recordingLogger();
    const reporter = createConnectionErrorReporter({ source: 'pkg: redis', logger: () => logger });
    const aggregate = new AggregateError([
      Object.assign(new Error('connect ECONNREFUSED ::1:6379'), { code: 'ECONNREFUSED' }),
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), {
        code: 'ECONNREFUSED',
      }),
    ]);

    reporter.report(aggregate);
    reporter.report(aggregate);

    expect(entries.map((e) => e.level)).toEqual(['warn', 'debug']);
    expect(entries[1].metadata?.['repeats']).toBe(1);
    expect(entries[1].message).toContain('connect ECONNREFUSED 127.0.0.1:6379');
  });

  it('logs consecutive identical errors at debug with a running count', () => {
    const { logger, entries } = recordingLogger();
    const reporter = createConnectionErrorReporter({ source: 's', logger: () => logger });

    for (let i = 0; i < 4; i++) reporter.report(new Error('refused'));

    expect(entries.map((e) => e.level)).toEqual(['warn', 'debug', 'debug', 'debug']);
    expect(entries.map((e) => e.metadata?.['repeats'])).toEqual([undefined, 1, 2, 3]);
    expect(entries[1].message).toBe('s: connection error repeated: Error: refused');
  });

  it('warns again when the message changes', () => {
    const { logger, entries } = recordingLogger();
    const reporter = createConnectionErrorReporter({ source: 's', logger: () => logger });

    reporter.report(new Error('read ECONNRESET'));
    reporter.report(new Error('connect ECONNREFUSED'));
    reporter.report(new Error('connect ECONNREFUSED'));
    reporter.report(new Error('read ECONNRESET'));

    expect(entries.map((e) => e.level)).toEqual(['warn', 'warn', 'debug', 'warn']);
    expect(entries[3].metadata?.['repeats']).toBeUndefined();
  });

  it('logs recovery once at info and resets, so the next outage warns again', () => {
    const { logger, entries } = recordingLogger();
    const reporter = createConnectionErrorReporter({ source: 's', logger: () => logger });

    reporter.report(new Error('refused'));
    reporter.report(new Error('refused'));
    reporter.recovered();
    reporter.recovered();
    reporter.report(new Error('refused'));

    expect(entries.map((e) => e.level)).toEqual(['warn', 'debug', 'info', 'warn']);
    expect(entries[2]).toEqual({
      level: 'info',
      message: 's: connection recovered after 2 error(s)',
      metadata: { source: 's', errors: 2 },
    });
  });

  it('logs nothing on recovery when no error was reported', () => {
    const { logger, entries } = recordingLogger();
    const reporter = createConnectionErrorReporter({ source: 's', logger: () => logger });

    reporter.recovered();

    expect(entries).toEqual([]);
  });

  it('reads the logger at call time, not at construction', () => {
    const { logger, entries } = recordingLogger();
    const holder: { current?: ConnectionErrorLogger } = {};
    const reporter = createConnectionErrorReporter({ source: 's', logger: () => holder.current });

    reporter.report(new Error('before'));
    holder.current = logger;
    reporter.report(new Error('after'));

    expect(entries.map((e) => e.metadata?.['error'])).toEqual(['Error: after']);
  });

  it('drops the event when no logger is registered, without throwing', () => {
    const reporter = createConnectionErrorReporter({ source: 's', logger: () => undefined });

    expect(() => {
      reporter.report(new Error('x'));
      reporter.recovered();
    }).not.toThrow();
  });

  it('never throws when the logger or its accessor throws', () => {
    const throwing: ConnectionErrorLogger = {
      warn: () => {
        throw new Error('sink down');
      },
      info: () => {
        throw new Error('sink down');
      },
      debug: () => {
        throw new Error('sink down');
      },
    };
    const viaLogger = createConnectionErrorReporter({ source: 's', logger: () => throwing });
    const viaAccessor = createConnectionErrorReporter({
      source: 's',
      logger: () => {
        throw new Error('accessor down');
      },
    });

    expect(() => {
      viaLogger.report(new Error('a'));
      viaLogger.report(new Error('a'));
      viaLogger.recovered();
      viaAccessor.report(new Error('a'));
    }).not.toThrow();
  });

  it('handles a logger whose methods reject', async () => {
    const lines: string[] = [];
    // Plain functions: a spy would mark the promise it returns as handled.
    const reject = (message: string): Promise<void> => {
      lines.push(message);
      return Promise.reject(new Error('sink down'));
    };
    const logger = { warn: reject, info: reject, debug: reject } as ConnectionErrorLogger;
    const reporter = createConnectionErrorReporter({ source: 's', logger: () => logger });
    const unhandled = await unhandledDuring(() => {
      reporter.report(new Error('a'));
      reporter.report(new Error('a'));
      reporter.recovered();
    });
    expect(lines).toHaveLength(3);
    expect(unhandled).toEqual([]);
  });

  it('logs a non-Error value by its rendered description', () => {
    const { logger, entries } = recordingLogger();
    const reporter = createConnectionErrorReporter({ source: 's', logger: () => logger });
    const hostile = {
      toString(): string {
        throw new Error('no');
      },
    };

    reporter.report('plain string');
    reporter.report(hostile);

    expect(entries.map((e) => e.metadata?.['error'])).toEqual([
      'Error: plain string',
      'Error: [object Object]',
    ]);
  });

  it('accepts its options through the exported type', () => {
    const options: ConnectionErrorReporterOptions = { source: 's', logger: () => undefined };
    const reporter: ConnectionErrorReporter = createConnectionErrorReporter(options);

    expect(typeof reporter.report).toBe('function');
  });
});

describe('attachConnectionErrorReporter', () => {
  it("routes 'error' to report and 'ready' to recovered", () => {
    const { logger, entries } = recordingLogger();
    const reporter = createConnectionErrorReporter({ source: 's', logger: () => logger });
    const client = fakeEmitter();

    expect(attachConnectionErrorReporter(client, reporter)).toBe(true);
    client.emit('error', new Error('refused'));
    client.emit('error', new Error('refused'));
    client.emit('ready');

    expect(client.count('error')).toBe(1);
    expect(client.count('ready')).toBe(1);
    expect(entries.map((e) => e.level)).toEqual(['warn', 'debug', 'info']);
  });

  it('attaches to a function-typed client (a class instance callable object)', () => {
    const reporter = createConnectionErrorReporter({ source: 's', logger: () => undefined });
    const emitter = fakeEmitter();
    const callable = Object.assign(() => undefined, { on: emitter.on.bind(emitter) });

    expect(attachConnectionErrorReporter(callable, reporter)).toBe(true);
    expect(emitter.count('error')).toBe(1);
  });

  it('attaches dropping listeners when no reporter is given, so the client never falls back to the console', () => {
    const client = fakeEmitter();

    expect(attachConnectionErrorReporter(client)).toBe(true);
    expect(client.count('error')).toBe(1);
    expect(client.count('ready')).toBe(1);
    expect(() => {
      client.emit('error', new Error('refused'));
      client.emit('ready');
    }).not.toThrow();
  });

  it('refuses a value with no on method', () => {
    const reporter = createConnectionErrorReporter({ source: 's', logger: () => undefined });

    expect(attachConnectionErrorReporter(null, reporter)).toBe(false);
    expect(attachConnectionErrorReporter(undefined, reporter)).toBe(false);
    expect(attachConnectionErrorReporter('client', reporter)).toBe(false);
    expect(attachConnectionErrorReporter({}, reporter)).toBe(false);
    expect(attachConnectionErrorReporter({ on: 'not a function' }, reporter)).toBe(false);
  });
});

it('observes rejecting reporters on client events', async () => {
  const client = fakeEmitter();
  const calls: string[] = [];
  attachConnectionErrorReporter(client, {
    report: () => {
      calls.push('error');
      return Promise.reject(new Error('report failed'));
    },
    recovered: () => {
      calls.push('ready');
      return Promise.reject(new Error('recovery failed'));
    },
  });
  const unhandled = await unhandledDuring(() => {
    client.emit('error', new Error('lost'));
    client.emit('ready');
  });
  expect(calls).toEqual(['error', 'ready']);
  expect(unhandled).toEqual([]);
});
