/**
 * Option values of the exceptions package: every member of every options
 * interface, checked with the shared fixture of odd values, then the error
 * handler's options at the surface an application uses.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { createMockPlugin, createTestApp, inject } from '@setu-ts/testing';
import type { IKernelApplication } from '@setu-ts/testing';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CAPABILITIES } from '@setu-ts/common';
import type { ILogger, OptionChecks } from '@setu-ts/common';

import { notFound } from '../../src/errors/exceptions.ts';
import { errorHandler } from '../../src/middleware/error-handler.ts';
import type { ErrorHandlerOptions } from '../../src/middleware/error-handler.ts';
import type { HttpErrorInit } from '../../src/errors/http-error.ts';
import type { OddValue } from '../../../common/test/fixtures/odd-values.ts';
import { ODD_VALUE_MARKER, refusedValues } from '../../../common/test/fixtures/odd-values.ts';

type Kind = keyof OptionChecks<never>;

/** How one option is checked: the shared check, a value that constructs, and what else it accepts. */
interface Case {
  readonly kind: Kind;
  /** A value the factory or class constructs with. */
  readonly control: unknown;
  /** Fixture labels this option accepts although its kind refuses them. */
  readonly accept?: readonly string[];
}

/** An option that needs no check, and why. */
interface Skip {
  readonly skip: string;
}

type Entry = Case | Skip;

function isSkip(entry: Entry): entry is Skip {
  return 'skip' in entry;
}

/** An optional member: left out is accepted, and so is a member present as `undefined`. */
function optional(kind: Kind, control: unknown, accept: readonly string[] = []): Case {
  return { kind, control, accept: ['undefined', ...accept] };
}

/**
 * Passes every value a kind refuses through `build` and expects a refusal that
 * names the option and repeats neither the fixture marker nor its contents.
 */
function checkOptions(
  subject: string,
  entries: Readonly<Record<string, Entry>>,
  build: (name: string, value: unknown) => void,
): void {
  describe(subject, () => {
    for (const [name, entry] of Object.entries(entries)) {
      if (isSkip(entry)) {
        it(`'${name}' needs no check`, () => {
          expect(entry.skip.length).toBeGreaterThan(0);
        });
        continue;
      }
      const named = new RegExp(`(^|[^A-Za-z0-9_])${name}([^A-Za-z0-9_]|$)`);
      it(`constructs with '${name}'`, () => {
        expect(() => build(name, entry.control)).not.toThrow();
      });
      const refused = refusedValues(entry.kind, entry.accept).map((value) => ({ name, ...value }));
      it.each(refused)('refuses $label for $name', ({ make }: OddValue) => {
        const value = make();
        // The shared checks inspect a value without taking ownership of its promise.
        if (value instanceof Promise) void value.catch(() => undefined);
        let error: unknown;
        try {
          build(name, value);
        } catch (failure) {
          error = failure;
        }
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toMatch(named);
        expect((error as Error).message).not.toContain(ODD_VALUE_MARKER);
      });
    }
  });
}

const handler = {
  format: {
    skip: 'selectFormatter refuses a format that is neither a built-in name nor a function',
  },
  includeStackTrace: optional('boolean', true),
  maskInternalErrors: optional('boolean', false),
  logErrors: optional('boolean', false),
  respond: optional('func', () => undefined),
  respondToUnmatched: optional('boolean', false),
} satisfies Record<keyof Required<ErrorHandlerOptions>, Entry>;

checkOptions('ErrorHandlerOptions', handler, (name, value) => {
  errorHandler({ [name]: value } as ErrorHandlerOptions);
});

const init = {
  statusCode: {
    skip: "an error's own field, written per throw; errorHandler serves an out-of-range status as 500",
  },
  message: { skip: "an error's own text, written per throw" },
  details: { skip: "an error's own structured details, serialized as written" },
  cause: { skip: "an error's own cause, forwarded to the Error cause chain" },
} satisfies Record<keyof Required<HttpErrorInit>, Entry>;

checkOptions('HttpErrorInit', init, () => undefined);

/** One line written to the recording logger. */
interface Logged {
  readonly level: string;
  readonly message: string;
  readonly metadata: Record<string, unknown> | undefined;
}

/** A logger that records every line written to it. */
function recordingLogger(): { readonly logger: ILogger; readonly lines: Logged[] } {
  const lines: Logged[] = [];
  const record =
    (level: string) =>
    (message: string, metadata?: Record<string, unknown>): void => {
      lines.push({ level, message, metadata });
    };
  const logger: ILogger = {
    level: 'trace',
    fatal: record('fatal'),
    error: record('error'),
    warn: record('warn'),
    info: record('info'),
    debug: record('debug'),
    trace: record('trace'),
    child: () => logger,
  };
  return { logger, lines };
}

/**
 * A started application whose `/boom` route throws, with the error handler
 * as the outermost middleware and a recording logger registered.
 */
async function erroringApp(
  thrown: Error,
  options: ErrorHandlerOptions,
): Promise<{ app: IKernelApplication; lines: Logged[] }> {
  const { logger, lines } = recordingLogger();
  const app = await createTestApp({
    plugins: [
      RuntimePlugin(),
      createMockPlugin({ name: 'logger', provides: CAPABILITIES.LOGGER, service: logger }),
    ],
    autoStart: false,
  });
  app.middleware.add(errorHandler({ logErrors: false, ...options }), {
    priority: 0,
    name: 'error-handler',
  });
  app.router.get('/boom', () => {
    throw thrown;
  });
  await app.start();
  return { app, lines };
}

/** Reads `/boom` as JSON. */
async function boom(
  app: IKernelApplication,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await inject(app, { method: 'GET', url: 'http://test.local/boom' });
  return { status: response.statusCode, body: response.json<Record<string, unknown>>() };
}

const BOOM = new Error('the disk is on fire');

describe('errorHandler option values', () => {
  it('refuses a boolean given as text, naming the option, before any middleware exists', () => {
    for (const name of ['includeStackTrace', 'maskInternalErrors', 'logErrors'] as const) {
      expect(() => errorHandler({ [name]: 'true' })).toThrow(
        new TypeError(
          `exceptions: '${name}' must be a boolean; received a string. Convert environment text yourself, for example value === 'true'.`,
        ),
      );
    }
    // Control: the boolean itself constructs the middleware.
    for (const value of [true, false]) {
      expect(
        typeof errorHandler({
          includeStackTrace: value,
          maskInternalErrors: value,
          logErrors: value,
        }),
      ).toBe('function');
    }
  });

  it('refuses a respond hook that is not a function', () => {
    expect(() => errorHandler({ respond: 'render' as never })).toThrow(
      new TypeError(
        "exceptions: 'respond' must be a function; received a string. Supply a callback.",
      ),
    );
    expect(typeof errorHandler({ respond: () => undefined })).toBe('function');
  });

  it('includes the stack only for the boolean true', async () => {
    for (const [value, present] of [
      [true, true],
      [false, false],
    ] as const) {
      const { app } = await erroringApp(notFound('User 42 does not exist'), {
        includeStackTrace: value,
      });
      try {
        const { body } = await boom(app);
        expect('stack' in body).toBe(present);
      } finally {
        await app.stop();
      }
    }
  });

  it('logs the caught error only while logErrors is true', async () => {
    const quiet = await erroringApp(BOOM, { logErrors: false });
    try {
      await boom(quiet.app);
      expect(quiet.lines).toEqual([]);
    } finally {
      await quiet.app.stop();
    }
    const loud = await erroringApp(BOOM, { logErrors: true });
    try {
      await boom(loud.app);
      expect(loud.lines.map(({ level, message }) => `${level} ${message}`)).toEqual([
        'error the disk is on fire',
      ]);
    } finally {
      await loud.app.stop();
    }
  });

  it('masks an internal error only while maskInternalErrors is true', async () => {
    const masked = await erroringApp(BOOM, { maskInternalErrors: true });
    try {
      expect((await boom(masked.app)).body).toEqual({
        statusCode: 500,
        message: 'Internal Server Error',
      });
    } finally {
      await masked.app.stop();
    }
    const open = await erroringApp(BOOM, { maskInternalErrors: false });
    try {
      expect((await boom(open.app)).body).toEqual({
        statusCode: 500,
        message: 'the disk is on fire',
      });
    } finally {
      await open.app.stop();
    }
  });

  it('awaits a respond hook that resolves asynchronously before its answer is used', async () => {
    const { app, lines } = await erroringApp(notFound('User 42 does not exist'), {
      logErrors: true,
      respond: async (error, ctx) => {
        await Promise.resolve();
        return ctx.response.status(418).html(`<h1>${error.statusCode}</h1>`);
      },
    });
    try {
      const response = await inject(app, { method: 'GET', url: 'http://test.local/boom' });
      expect(response.statusCode).toBe(418);
      expect(response.body).toBe('<h1>404</h1>');
      // The log reports the status the hook's finished response serves.
      expect(lines).toEqual([
        {
          level: 'warn',
          message: 'User 42 does not exist',
          metadata: expect.objectContaining({ statusCode: 418 }),
        },
      ]);
    } finally {
      await app.stop();
    }
  });

  it('serves the result of a synchronous respond hook unchanged', async () => {
    const { app } = await erroringApp(notFound('User 42 does not exist'), {
      respond: (error, ctx) =>
        ctx.response.status(error.statusCode).text(`hook ${error.statusCode}`),
    });
    try {
      const response = await inject(app, { method: 'GET', url: 'http://test.local/boom' });
      expect(response.statusCode).toBe(404);
      expect(response.body).toBe('hook 404');
    } finally {
      await app.stop();
    }
  });
});

/** Calls that take an options object, given the value in its place. */
const objectReaders: Readonly<Record<string, (value: never) => unknown>> = {
  errorHandler: (value) => errorHandler(value),
};

describe.each(Object.keys(objectReaders))('%s: the options object', (name) => {
  it.each(refusedValues('object'))('refuses $label', ({ label, make }) => {
    // Left out means the defaults, where the argument is optional.
    if (label === 'undefined') return;
    const value = make() as never;
    void Promise.resolve(value).catch(() => {});
    expect(() => objectReaders[name]!(value)).toThrow(/must be an? /);
  });

  it('accepts a class instance', () => {
    class Empty {}
    expect(() => objectReaders[name]!(new Empty() as never)).not.toThrow();
  });
});
