import { describe, expect, it } from 'vitest';
import type { ILogger, IPlugin, ITraceDiagnosticsSource, OptionChecks } from '@setu-ts/common';
import { BAGGAGE_HEADER, CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { ODD_VALUE_MARKER, refusedValues } from '../../../common/test/fixtures/odd-values.ts';
import type { OddValue } from '../../../common/test/fixtures/odd-values.ts';
import { TELEMETRY_BAGGAGE_STATE_KEY } from '../../src/interfaces/index.ts';
import { readInstrumentations, TelemetryPlugin } from '../../src/plugin/telemetry-plugin.ts';
import { createFakeTracerHost } from '../fixtures/fake-tracer-host.ts';
import { recordingLogger } from '../fixtures/recording-logger.ts';

type Kind = keyof OptionChecks<never>;

/** How one option is exercised: its check kind, a legal value, and where the value goes. */
interface Case {
  readonly kind: Kind;
  /** A value that must construct. */
  readonly control: unknown;
  /** The option must be given: leaving it out is refused too. */
  readonly required?: true;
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
 * Runs the table for one options interface. Every option may be left out
 * unless its case says otherwise; every other value its kind refuses must
 * stop construction naming the option and nothing of the value, and the
 * control must construct.
 */
function exercise(
  subject: string,
  prefix: string,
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
      const name = prefix === '' ? option : `${prefix}.${option}`;
      const legal = entry.required ? entry.accept : ['undefined', ...(entry.accept ?? [])];
      for (const { label, make } of refusedValues(entry.kind, legal) as readonly OddValue[]) {
        it(`refuses ${name} given ${label}`, async () => {
          const value = make();
          // A refused value may be a rejected promise; a handler keeps the run clean.
          void Promise.resolve(value).catch(() => undefined);
          const message = await refusalOf(() => build(entry.set(value)));
          expect(message).toMatch(new RegExp(`'${name.replaceAll('.', '\\.')}(?:'|\\[| key)`));
          expect(message).not.toContain(ODD_VALUE_MARKER);
        });
      }
      it(`accepts ${option} given a value of its kind`, async () => {
        expect(await build(entry.set(entry.control))).toBeDefined();
      });
    }
  });
}

const plugin = (options: unknown): IPlugin => TelemetryPlugin(options as never);
const tracerProviderFactory = (): Promise<ReturnType<typeof createFakeTracerHost>> =>
  Promise.resolve(createFakeTracerHost());

exercise('TelemetryPluginOptions', '', plugin, {
  serviceName: {
    kind: 'text',
    control: 'orders',
    accept: ['empty text'],
    set: (serviceName) => ({ serviceName }),
  },
  serviceVersion: { kind: 'text', control: '1.2.3', set: (serviceVersion) => ({ serviceVersion }) },
  exporter: { kind: 'oneOf', control: 'console', set: (exporter) => ({ exporter }) },
  endpoint: {
    kind: 'text',
    control: 'http://otel:4318/v1/traces',
    set: (endpoint) => ({ endpoint }),
  },
  headers: {
    kind: 'record',
    control: { authorization: 'Bearer token' },
    set: (headers) => ({ headers }),
  },
  sampling: {
    kind: 'object',
    control: { type: 'traceidratio' },
    set: (sampling) => ({ sampling }),
  },
  tracerProviderFactory: {
    kind: 'func',
    control: tracerProviderFactory,
    set: (factory) => ({ tracerProviderFactory: factory }),
  },
  middleware: { kind: 'boolean', control: false, set: (middleware) => ({ middleware }) },
  contextPropagation: {
    kind: 'boolean',
    control: false,
    set: (contextPropagation) => ({ contextPropagation }),
  },
  registerGlobal: {
    kind: 'boolean',
    control: false,
    set: (registerGlobal) => ({ registerGlobal }),
  },
  contextManagerFactory: {
    kind: 'func',
    control: () => Promise.resolve({ enable: () => undefined, disable: () => undefined }),
    set: (factory) => ({ contextManagerFactory: factory }),
  },
  spanProcessor: { kind: 'oneOf', control: 'batch', set: (spanProcessor) => ({ spanProcessor }) },
  batch: { skip: 'covered below, with the span processor it needs' },
  instrumentations: {
    kind: 'object',
    control: { http: true },
    set: (instrumentations) => ({ instrumentations }),
  },
  redaction: {
    skip: 'a policy is checked by createRedactionService; a service is an injected instance',
  },
  queryParameters: {
    kind: 'oneOf',
    control: 'redact',
    set: (queryParameters) => ({ queryParameters }),
  },
  diagnostics: { skip: 'compileTraceDiagnosticsPolicy refuses every invalid member' },
  baggage: { kind: 'object', control: { keys: ['a'] }, set: (baggage) => ({ baggage }) },
});

exercise('SamplingConfig', 'sampling', (sampling) => plugin({ sampling }), {
  type: { kind: 'oneOf', control: 'traceidratio', required: true, set: (type) => ({ type }) },
  ratio: {
    kind: 'number',
    control: 0.5,
    accept: ['zero', 'one'],
    set: (ratio) => ({ type: 'traceidratio', ratio }),
  },
  parentBased: {
    kind: 'boolean',
    control: false,
    set: (parentBased) => ({ type: 'traceidratio', parentBased }),
  },
});

exercise('BaggageConfig', 'baggage', (baggage) => plugin({ baggage }), {
  keys: {
    kind: 'textList',
    control: ['tenant.id'],
    accept: ['function', 'empty list'],
    set: (keys) => ({ keys }),
  },
  copyToSpans: {
    kind: 'boolean',
    control: true,
    set: (copyToSpans) => ({ keys: ['a'], copyToSpans }),
  },
});

exercise(
  'InstrumentationConfig',
  'instrumentations.http',
  (http) => plugin({ instrumentations: { http } }),
  {
    instrumentation: { skip: 'an injected OpenTelemetry instrumentation instance' },
    config: { kind: 'record', control: { ignoreUrls: ['/health'] }, set: (config) => ({ config }) },
  },
);

/** A plugin that provides a recording logger under the logger capability. */
function recordingLoggerPlugin(logger: ILogger): IPlugin {
  return {
    name: 'recording-logger',
    version: '1.0.0',
    provides: [CAPABILITIES.LOGGER],
    register(ctx) {
      ctx.services.register(CAPABILITIES.LOGGER, logger);
    },
  };
}

describe('TelemetryPlugin option values at the application', () => {
  it.each(refusedValues('object', ['undefined']))('refuses $label as the options', ({ make }) => {
    expect(() => plugin(make())).toThrow("telemetry-plugin: 'options'");
  });

  it.each(refusedValues('object', ['undefined']))('refuses batch given $label', ({ make }) => {
    expect(() => plugin({ exporter: 'console', spanProcessor: 'batch', batch: make() })).toThrow(
      "telemetry-plugin: 'batch'",
    );
  });

  it('refuses an exporter that is blank or names none of the two', () => {
    for (const exporter of ['', 'stdout']) {
      expect(() => plugin({ exporter })).toThrow(
        expect.objectContaining({
          message: expect.stringContaining("telemetry-plugin: 'exporter'"),
        }),
      );
    }
  });

  it('starts with no exporter and answers a request (control)', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), plugin({ serviceName: 'orders' })],
    });
    app.router.get('/ok', (ctx) => ctx.response.text('ok'));
    await app.start();
    try {
      expect((await app.inject({ method: 'GET', url: '/ok' })).statusCode).toBe(200);
    } finally {
      await app.stop();
    }
  });

  it('runs the application tracer provider when no exporter is given, called on the options', async () => {
    const host = createFakeTracerHost();
    let receiver: string | undefined;
    const options = {
      tag: 'orders',
      tracerProviderFactory(this: { tag: string }) {
        receiver = this.tag;
        return Promise.resolve(host);
      },
    };
    const app = createApplication({ plugins: [RuntimePlugin(), plugin(options)] });
    app.router.get('/ok', (ctx) => ctx.response.text('ok'));
    await app.start();
    try {
      expect((await app.inject({ method: 'GET', url: '/ok' })).statusCode).toBe(200);
      expect(receiver).toBe('orders');
      expect(host.recordedCalls.some((call) => call.type === 'startSpan')).toBe(true);
      expect(
        app.services.get<ITraceDiagnosticsSource>(CAPABILITIES.TRACE_DIAGNOSTICS).read('app', 0)
          .coverage,
      ).toBe('custom-provider');
    } finally {
      await app.stop();
    }
  });

  it('counts a baggage key only for a predicate answer of exactly true, warning once', async () => {
    const { lines, logger } = recordingLogger();
    const answers = new Map<string, unknown>([
      ['tenant', true],
      ['user.email', Promise.resolve(true)],
    ]);
    const receivers: unknown[] = [];
    const options = {
      tracerProviderFactory,
      baggage: {
        origin: 'orders',
        keys(this: { origin: string }, key: string): unknown {
          receivers.push(this.origin);
          return answers.get(key);
        },
      },
    };
    const app = createApplication({
      plugins: [RuntimePlugin(), recordingLoggerPlugin(logger), plugin(options)],
    });
    const kept: unknown[] = [];
    app.router.get('/ok', (ctx) => {
      kept.push(ctx.state.get(TELEMETRY_BAGGAGE_STATE_KEY));
      return ctx.response.text('ok');
    });
    await app.start();
    try {
      for (let request = 0; request < 2; request++) {
        const response = await app.inject({
          method: 'GET',
          url: '/ok',
          headers: { [BAGGAGE_HEADER]: 'tenant=t-1,user.email=x@y.z' },
        });
        expect(response.statusCode).toBe(200);
      }
    } finally {
      await app.stop();
    }
    // Two keys per request, each asked on the object that holds the predicate.
    expect(receivers).toEqual(['orders', 'orders', 'orders', 'orders']);
    expect(kept).toEqual([{ tenant: 't-1' }, { tenant: 't-1' }]);
    const answersLogged = lines.filter((line) => line.message.includes("'baggage.keys'"));
    expect(answersLogged.filter((line) => line.level === 'warn')).toHaveLength(1);
    expect(answersLogged[0]?.message).toContain('received a promise');
  });

  it('refuses an instrumentation name that is none of the nine, and a value that is no switch', () => {
    expect(() => plugin({ instrumentations: { httpd: true } })).toThrow(
      expect.objectContaining({
        message: expect.stringContaining("telemetry-plugin: 'instrumentations'"),
      }),
    );
    expect(() => plugin({ instrumentations: { http: 'yes' } })).toThrow(
      expect.objectContaining({
        message: expect.stringContaining("telemetry-plugin: 'instrumentations.http'"),
      }),
    );
  });

  it('keeps true and an object, and leaves out false and an omitted name', () => {
    expect(
      readInstrumentations({
        http: true,
        fetch: false,
        pg: { config: { ignoreUrls: ['/health'] } },
      }),
    ).toEqual({ http: true, pg: { config: { ignoreUrls: ['/health'] } } });
  });

  it('switches on the instrumentations set to true and skips the one set to false', async () => {
    const { lines, logger } = recordingLogger();
    const { TracerProvider } = await import('@opentelemetry/sdk-trace');
    const provider = new TracerProvider();
    const host = { ...createFakeTracerHost(), otelProvider: provider };
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        recordingLoggerPlugin(logger),
        plugin({
          tracerProviderFactory: () => Promise.resolve(host),
          instrumentations: { http: true, ioredis: false },
        }),
      ],
    });
    await app.start();
    try {
      const enabled = lines
        .filter((line) => line.message.startsWith('Auto-instrumentation enabled'))
        .map((line) => line.metadata?.['kind']);
      expect(enabled).toEqual(['http']);
    } finally {
      await app.stop();
      await provider.shutdown();
    }
  });

  it('calls the context manager factory on the options object', async () => {
    let receiver: string | undefined;
    const options = {
      tag: 'orders',
      exporter: 'console',
      contextManagerFactory(this: { tag: string }) {
        receiver = this.tag;
        return Promise.resolve({ enable: () => undefined, disable: () => undefined });
      },
    };
    const app = createApplication({ plugins: [RuntimePlugin(), plugin(options)] });
    await app.start();
    try {
      expect(receiver).toBe('orders');
    } finally {
      await app.stop();
    }
  });
});
