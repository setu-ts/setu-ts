import { describe, expect, it, vi } from 'vitest';
import type { ILogger, OptionChecks } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { ODD_VALUE_MARKER, refusedValues } from '../../../common/test/fixtures/odd-values.ts';
import type { OddValue } from '../../../common/test/fixtures/odd-values.ts';
import { ConsoleLogger } from '../../src/loggers/console-logger.ts';
import type { PinoFactory } from '../../src/loggers/pino-logger.ts';
import { NoopLogger } from '../../src/loggers/noop-logger.ts';
import { PinoLogger } from '../../src/loggers/pino-logger.ts';
import { composeLoggerRedaction, LoggerPlugin } from '../../src/plugin/logger-plugin.ts';
import { CustomLogger } from '../../src/loggers/custom-logger.ts';
import { createRequestLoggerMiddleware } from '../../src/middleware/request-logger.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { RecordingLogger } from '../fixtures/recording-logger.ts';

type Kind = keyof OptionChecks<never>;

/** How one option is exercised: its check kind, a legal value, and where the value goes. */
interface Case {
  readonly kind: Kind;
  /** A value that must construct. */
  readonly control: unknown;
  /** Fixture labels this option accepts although its kind refuses them by default. */
  readonly accept?: readonly string[];
  /** Builds the options with `value` at this option's place. */
  readonly set: (value: unknown) => unknown;
}

/** An option no value check is written for, and why. */
interface Skipped {
  readonly skip: string;
}

/**
 * Runs the table for one options interface. Every option here may be left
 * out, so `undefined` is legal; every other value its kind refuses must stop
 * construction naming the option and nothing of the value, and the control
 * must construct.
 */
function exercise(
  subject: string,
  build: (options: unknown) => unknown,
  cases: Readonly<Record<string, Case | Skipped>>,
): void {
  const refusalOf = async (run: () => unknown): Promise<string> => {
    try {
      await run();
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    throw new Error('expected a refusal');
  };
  describe(subject, () => {
    for (const [option, entry] of Object.entries(cases)) {
      if ('skip' in entry) continue;
      const refused = refusedValues(entry.kind, ['undefined', ...(entry.accept ?? [])]);
      for (const { label, make } of refused as readonly OddValue[]) {
        it(`refuses ${option} given ${label}`, async () => {
          const value = make();
          // A refused value may be a rejected promise; a handler keeps the run clean.
          void Promise.resolve(value).catch(() => undefined);
          const message = await refusalOf(() => build(entry.set(value)));
          expect(message).toMatch(new RegExp(`'${option.replaceAll('.', '\\.')}(?:'|\\[| key)`));
          expect(message).not.toContain(ODD_VALUE_MARKER);
        });
      }
      it(`accepts ${option} given a value of its kind`, async () => {
        expect(await build(entry.set(entry.control))).toBeDefined();
      });
    }
  });
}

/** A Pino-shaped logger a `PinoFactory` can answer. */
function fakePino(): ReturnType<PinoFactory> {
  const pino = {
    level: 'info',
    fatal(): void {},
    error(): void {},
    warn(): void {},
    info(): void {},
    debug(): void {},
    trace(): void {},
    child(): ReturnType<PinoFactory> {
      return pino;
    },
  };
  return pino;
}

const pinoFactory: PinoFactory = () => fakePino();
const runtime = createFakeRuntime().runtime;

exercise(
  'LoggerPluginOptions',
  (options) => LoggerPlugin(options as Parameters<typeof LoggerPlugin>[0]),
  {
    level: { kind: 'oneOf', control: 'debug', set: (level) => ({ level }) },
    transport: { kind: 'oneOf', control: 'noop', set: (transport) => ({ transport }) },
    logger: {
      skip: 'an injected ILogger instance; its presence is agreed with transport by the plugin',
    },
    pretty: { kind: 'boolean', control: true, set: (pretty) => ({ pretty }) },
    redact: {
      kind: 'textList',
      control: ['password'],
      accept: ['empty list'],
      set: (redact) => ({ redact }),
    },
    redaction: {
      skip: 'a policy is checked by createRedactionService; a service is an injected instance',
    },
    requestLogging: {
      kind: 'boolean',
      control: true,
      set: (requestLogging) => ({ requestLogging }),
    },
    slowRequestThreshold: {
      kind: 'number',
      control: 5000,
      accept: ['zero'],
      set: (slowRequestThreshold) => ({ slowRequestThreshold }),
    },
    excludePaths: {
      kind: 'pathPatterns',
      control: ['/health'],
      set: (excludePaths) => ({ excludePaths }),
    },
    pinoFactory: { kind: 'func', control: pinoFactory, set: (pinoFactory) => ({ pinoFactory }) },
  },
);

exercise(
  'ConsoleLoggerOptions',
  (options) =>
    new ConsoleLogger(runtime, options as ConstructorParameters<typeof ConsoleLogger>[1]),
  {
    level: { kind: 'oneOf', control: 'debug', set: (level) => ({ level }) },
    pretty: { kind: 'boolean', control: true, set: (pretty) => ({ pretty }) },
    redact: {
      kind: 'textList',
      control: ['password'],
      accept: ['empty list'],
      set: (redact) => ({ redact }),
    },
    redaction: {
      skip: 'a policy is checked by createRedactionService; a service is an injected instance',
    },
    bindings: { kind: 'record', control: { service: 'orders' }, set: (bindings) => ({ bindings }) },
  },
);

exercise(
  'NoopLoggerOptions',
  (options) => new NoopLogger(options as ConstructorParameters<typeof NoopLogger>[0]),
  {
    level: { kind: 'oneOf', control: 'debug', set: (level) => ({ level }) },
    bindings: { kind: 'record', control: { service: 'orders' }, set: (bindings) => ({ bindings }) },
  },
);

exercise(
  'PinoLoggerOptions',
  (options) => PinoLogger.create(options as Parameters<typeof PinoLogger.create>[0]),
  {
    level: { kind: 'oneOf', control: 'debug', set: (level) => ({ level, pinoFactory }) },
    redact: {
      kind: 'textList',
      control: ['password'],
      accept: ['empty list'],
      set: (redact) => ({ redact, pinoFactory }),
    },
    redaction: {
      skip: 'a policy is checked by createRedactionService; a service is an injected instance',
    },
    bindings: {
      kind: 'record',
      control: { service: 'orders' },
      set: (bindings) => ({ bindings, pinoFactory }),
    },
    pinoFactory: { kind: 'func', control: pinoFactory, set: (pinoFactory) => ({ pinoFactory }) },
  },
);

exercise(
  'RequestLoggerOptions',
  (options) =>
    createRequestLoggerMiddleware(options as Parameters<typeof createRequestLoggerMiddleware>[0]),
  {
    slowRequestThreshold: {
      kind: 'number',
      control: 5000,
      accept: ['zero'],
      set: (slowRequestThreshold) => ({ slowRequestThreshold }),
    },
    excludePaths: {
      kind: 'pathPatterns',
      control: ['/health'],
      set: (excludePaths) => ({ excludePaths }),
    },
  },
);

describe('logger options objects', () => {
  const builders: readonly (readonly [string, (options: never) => unknown])[] = [
    ['LoggerPlugin', (options) => LoggerPlugin(options)],
    ['ConsoleLogger', (options) => new ConsoleLogger(runtime, options)],
    ['NoopLogger', (options) => new NoopLogger(options)],
    ['PinoLogger', (options) => PinoLogger.create(options)],
    ['request logger', (options) => createRequestLoggerMiddleware(options)],
  ];
  describe.each(builders)('%s', (_name, build) => {
    it.each(refusedValues('object', ['undefined']))('refuses $label', async ({ make }) => {
      const run = async (): Promise<unknown> => await build(make() as never);
      await expect(run()).rejects.toThrow("logger-plugin: 'options'");
    });
  });
});

describe('metadata given during a request is never refused', () => {
  it('a console child keeps any key and writes', () => {
    const write = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const child = new ConsoleLogger(runtime, { redact: ['token'] }).child({ '': 1, token: 't' });
      child.child({ ' b': 2 }).info('hello');
      const entry = JSON.parse(String(write.mock.calls[0]?.[0])) as Record<string, unknown>;
      expect(entry).toMatchObject({ '': 1, ' b': 2, msg: 'hello' });
      expect(entry['token']).not.toBe('t');
    } finally {
      write.mockRestore();
    }
  });

  it('a pino child and a no-op child accept it too', async () => {
    const pino = await PinoLogger.create({ pinoFactory });
    expect(() => pino.child({ '': 1 }).info('hello')).not.toThrow();
    expect(() => new NoopLogger().child({ '': 1 }).info('hello')).not.toThrow();
  });

  it('a custom logger receives it', () => {
    const inner = new RecordingLogger();
    const logger = new CustomLogger(inner, 'info', composeLoggerRedaction(undefined, []));
    expect(() => logger.child({ '': 1 }).info('hello')).not.toThrow();
  });
});

describe('LoggerPlugin option values at the application', () => {
  const custom = { logger: new RecordingLogger() };
  const build = (options: unknown): unknown =>
    LoggerPlugin(options as Parameters<typeof LoggerPlugin>[0]);

  it.each([
    ['console', {}],
    ['custom', custom],
    ['noop', {}],
  ] as const)('stops before an application exists for an unknown %s level', (transport, extra) => {
    expect(() => build({ transport, level: 'loud', ...extra })).toThrow(
      expect.objectContaining({ message: expect.stringContaining("logger-plugin: 'level'") }),
    );
  });

  it.each([
    ['console', {}],
    ['custom', custom],
    ['noop', {}],
  ] as const)('hands a known level to the %s logger (control)', async (transport, extra) => {
    const app = createApplication({
      plugins: [RuntimePlugin(), LoggerPlugin({ transport, level: 'debug', ...extra })],
    });
    await app.start();
    try {
      app.router.get('/ok', (ctx) => ctx.response.text('ok'));
      expect((await app.inject({ method: 'GET', url: '/ok' })).statusCode).toBe(200);
      expect(app.services.get<ILogger>(CAPABILITIES.LOGGER).level).toBe('debug');
    } finally {
      await app.stop();
    }
  });

  it('refuses a transport that names no logger', () => {
    expect(() => build({ transport: 'file' })).toThrow(
      expect.objectContaining({ message: expect.stringContaining("logger-plugin: 'transport'") }),
    );
  });

  it('refuses a threshold below zero and keeps one of zero (control)', () => {
    expect(() => LoggerPlugin({ requestLogging: true, slowRequestThreshold: -1 })).toThrow(
      expect.objectContaining({
        message: expect.stringContaining("logger-plugin: 'slowRequestThreshold'"),
      }),
    );
    expect(() => LoggerPlugin({ requestLogging: true, slowRequestThreshold: 0 })).not.toThrow();
  });
});
