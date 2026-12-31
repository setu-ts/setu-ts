/**
 * The kernel's option values, read through the shared checks.
 *
 * Every options interface the kernel receives has a table here: each member
 * names the check that reads it, the odd values it accepts beyond that check's
 * own, and one accepted control. A member that gets no check says why. Each
 * refused value is built at the real surface, and the refusal must name the
 * member and must not carry the value's contents.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES, RouteRegistrationError } from '@setu-ts/common';
import type {
  EnvVarSpec,
  HealthIndicatorOptions,
  IHttpAdapter,
  IPlugin,
  IPluginContext,
  IRequestContext,
  MetricConfig,
  MiddlewareFunction,
  MiddlewareOptions,
  RegisterOptions,
  RouteDefinition,
  RouteMiddlewareGroups,
  StartOptions,
} from '@setu-ts/common';
import type { OptionChecks } from '@setu-ts/common';

import type { ApplicationOptions, KernelDiagnosticsLabelOptions } from '../../src/index.ts';
import { createApplication } from '../../src/application/application.ts';
import { MiddlewarePipeline } from '../../src/pipeline/middleware-pipeline.ts';
import { ServiceRegistry } from '../../src/registry/service-registry.ts';
import { Router } from '../../src/router/router.ts';
import { resolveVersioning } from '../../src/router/versioning.ts';
import type { VersioningStrategy } from '../../src/router/versioning.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { runtimePlugin } from '../fixtures/runtime-plugin.ts';
import {
  ODD_VALUE_MARKER,
  oddValues,
  refusedValues,
} from '../../../common/test/fixtures/odd-values.ts';

/** The shared check a member is read with. */
type Kind = keyof OptionChecks<never>;

/** A member that gets no check here, and why. */
interface Skipped {
  readonly skip: string;
}

/** How one options member is read, and what it accepts. */
interface Checked {
  /** The shared check the member is read with. */
  readonly kind: Kind;
  /** An accepted value; building with it must succeed. */
  readonly control: unknown;
  /** Builds the kernel surface with the member set to a value. */
  readonly build: (value: unknown) => unknown | Promise<unknown>;
  /** Labels of odd values this member accepts beyond its check's own. */
  readonly accept?: readonly string[];
  /** Labels among a check's accepted values that this member refuses anyway. */
  readonly refuseAlso?: readonly string[];
  /** The member's name as its message carries it, when it differs. */
  readonly named?: string;
  /** The class a refusal must have, when the member's surface has its own. */
  readonly errorClass?: new (...args: never[]) => Error;
  /** Labels whose refusal quotes the received text, beyond the ones that always may. */
  readonly echoes?: readonly string[];
}

type Case = Checked | Skipped;

/** Odd values whose refusal message names a key or a grammar and may echo it. */
const ECHOES_CONTENT = new Set([
  'marked record',
  'marked invalid key',
  'path with control character',
]);

type Outcome = { readonly ok: true } | { readonly ok: false; readonly error: Error };

/** Runs a build and reports whether it succeeded, keeping a thrown error. */
async function outcome(build: () => unknown): Promise<Outcome> {
  try {
    await build();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error : new Error(String(error)) };
  }
}

/** Builds one options interface's tables: a control, then every refused odd value. */
function optionCases<T extends object>(
  title: string,
  cases: Record<keyof Required<T>, Case>,
): void {
  describe(title, () => {
    for (const [member, c] of Object.entries(cases) as [string, Case][]) {
      // A member with a skip reason is documented by the table and not built.
      if ('skip' in c) continue;
      describe(member, () => {
        const named = c.named ?? member;
        it('builds with an accepted control', async () => {
          const result = await outcome(() => c.build(c.control));
          expect(result).toEqual({ ok: true });
        });
        const refused = [
          ...refusedValues(c.kind, c.accept),
          ...oddValues.filter(({ label }) => c.refuseAlso?.includes(label) === true),
        ];
        for (const { label, make } of refused) {
          it(`refuses ${label}`, async () => {
            const value = make();
            // The checks inspect a value without taking ownership of its promise.
            if (value instanceof Promise) void value.catch(() => undefined);
            const result = await outcome(() => c.build(value));
            expect(result.ok).toBe(false);
            if (result.ok) return;
            // The name may be qualified (`VAR.type`, `diagnostics.labels.routes`).
            expect(result.error.message).toContain(named);
            if (!ECHOES_CONTENT.has(label) && c.echoes?.includes(label) !== true) {
              expect(result.error.message).not.toContain(ODD_VALUE_MARKER);
            }
            if (c.errorClass !== undefined) {
              expect(result.error).toBeInstanceOf(c.errorClass);
            }
          });
        }
      });
    }
  });
}

const handler: RouteDefinition['handler'] = (ctx: IRequestContext) => ctx.response.text('ok');
const pass: MiddlewareFunction = (_ctx, next) => next();

/** A started application whose one plugin calls `body` while it registers. */
function startWith(body: (ctx: IPluginContext) => void, env: Record<string, string> = {}) {
  return createApplication({
    plugins: [runtimePlugin(env), { name: 'option-holder', version: '1.0.0', register: body }],
  }).start();
}

/** A plugin registering the fake runtime and its HTTP adapter, for `start()`. */
function listeningPlugin(): IPlugin {
  const fake = createFakeRuntime();
  return {
    name: 'fake-runtime',
    version: '1.0.0',
    provides: [CAPABILITIES.RUNTIME, CAPABILITIES.HTTP_ADAPTER],
    register(ctx) {
      ctx.services.register(CAPABILITIES.RUNTIME, fake.runtime);
      ctx.services.register(CAPABILITIES.HTTP_ADAPTER, fake.adapter as IHttpAdapter);
    },
  };
}

/** Starts an application with the given start options, then stops it. */
async function start(options: StartOptions): Promise<void> {
  const app = createApplication({ plugins: [listeningPlugin()] });
  try {
    await app.start(options);
  } finally {
    await app.stop();
  }
}

const route = (definition: RouteDefinition): void => new Router().get('/x', definition);

optionCases<ApplicationOptions>('ApplicationOptions', {
  plugins: {
    // An entry is read as a plugin object, so its refusal names `plugin`.
    kind: 'textList',
    control: [],
    accept: ['undefined'],
    refuseAlso: ['marked list'],
    named: 'plugin',
    build: (value) => createApplication({ plugins: value as IPlugin[] }),
  },
  diagnostics: {
    kind: 'object',
    control: { labels: { routes: ['/x'] } },
    accept: ['undefined'],
    build: (value) => createApplication({ diagnostics: value } as unknown as ApplicationOptions),
  },
  versioning: {
    // An object without a strategy is refused by the name of the missing member.
    kind: 'object',
    control: { strategy: 'uri' },
    accept: ['undefined'],
    refuseAlso: ['empty record', 'class instance', 'marked invalid key', 'marked record'],
    build: (value) => createApplication({ versioning: value as VersioningStrategy }),
  },
  requestIdHeader: {
    kind: 'boolean',
    control: false,
    accept: ['undefined'],
    build: (value) => createApplication({ requestIdHeader: value as boolean }),
  },
});

optionCases<KernelDiagnosticsLabelOptions>('KernelDiagnosticsLabelOptions', {
  plugins: {
    kind: 'textList',
    control: ['fake-runtime'],
    accept: ['undefined'],
    build: (value) =>
      createApplication({ diagnostics: { labels: { plugins: value as string[] } } }),
  },
  capabilities: {
    kind: 'textList',
    control: ['logger'],
    accept: ['undefined'],
    build: (value) =>
      createApplication({ diagnostics: { labels: { capabilities: value as string[] } } }),
  },
  routes: {
    kind: 'textList',
    control: ['/users'],
    accept: ['undefined'],
    build: (value) => createApplication({ diagnostics: { labels: { routes: value as string[] } } }),
  },
  middleware: {
    kind: 'textList',
    control: ['auth'],
    accept: ['undefined'],
    build: (value) =>
      createApplication({ diagnostics: { labels: { middleware: value as string[] } } }),
  },
});

/** Every member of the three strategies. */
type VersioningMembers = Record<'strategy' | 'defaultVersion' | 'header' | 'parameter', unknown>;

optionCases<VersioningMembers>('VersioningStrategy', {
  strategy: {
    kind: 'oneOf',
    control: 'uri',
    build: (value) => resolveVersioning({ strategy: value } as unknown as VersioningStrategy),
  },
  defaultVersion: {
    kind: 'text',
    control: 'v1',
    accept: ['undefined', 'numeric text', 'true text', 'false text', 'marked text'],
    refuseAlso: ['path with control character'],
    build: (value) =>
      resolveVersioning({ strategy: 'uri', defaultVersion: value } as VersioningStrategy),
  },
  header: {
    kind: 'text',
    // White space at the edges is dropped, as it is for a request header.
    control: ' X-Version ',
    refuseAlso: ['path with control character'],
    echoes: ['text with trailing format character'],
    build: (value) =>
      resolveVersioning({ strategy: 'header', header: value } as VersioningStrategy),
  },
  parameter: {
    kind: 'text',
    control: ' version ',
    accept: ['text with trailing format character'],
    build: (value) =>
      resolveVersioning({ strategy: 'media-type', parameter: value } as VersioningStrategy),
  },
});

optionCases<StartOptions>('StartOptions', {
  port: {
    kind: 'number',
    control: 8080,
    accept: ['zero', 'one', 'undefined'],
    refuseAlso: ['negative', 'fraction', 'NaN', 'Infinity', 'negative Infinity'],
    build: (value) => start({ port: value as number }),
  },
  hostname: {
    kind: 'text',
    control: '127.0.0.1',
    accept: ['undefined', 'numeric text'],
    build: (value) => start({ hostname: value as string }),
  },
  drainTimeoutMs: {
    // The shutdown timeout check refuses the same values.
    kind: 'timerMs',
    control: 0,
    accept: ['undefined', 'zero'],
    build: (value) => start({ drainTimeoutMs: value as number }),
  },
  hookTimeoutMs: {
    kind: 'timerMs',
    control: 0,
    accept: ['undefined', 'zero'],
    build: (value) => start({ hookTimeoutMs: value as number }),
  },
});

optionCases<IPlugin>('IPlugin', {
  name: {
    skip: 'plugin identity; two plugins with one name are refused at start()',
  },
  version: {
    skip: 'plugin identity, reported by diagnostics only',
  },
  dependencies: {
    skip: 'capability tokens the resolver looks up; an unknown one is refused at start()',
  },
  optionalDependencies: {
    skip: 'capability tokens the resolver looks up when a provider is declared',
  },
  provides: {
    skip: 'capability tokens the resolver indexes; a second provider of one is refused at start()',
  },
  consumes: {
    skip: 'capability tokens resolved lazily and warned about',
  },
  priority: {
    kind: 'number',
    control: 10.5,
    accept: ['zero', 'negative', 'fraction', 'one', 'undefined'],
    build: (value) =>
      createApplication().register({
        name: 'p',
        version: '1.0.0',
        register() {},
        priority: value as number,
      }),
  },
  register: {
    skip: 'the kernel calls it at start(), where a value that is not a function fails',
  },
});

optionCases<MiddlewareOptions>('MiddlewareOptions', {
  priority: {
    kind: 'number',
    control: -1.5,
    accept: ['zero', 'negative', 'fraction', 'one', 'undefined'],
    build: (value) => new MiddlewarePipeline().add(pass, { priority: value as number }),
  },
  name: {
    kind: 'text',
    control: 'auth',
    accept: ['undefined'],
    build: (value) => new MiddlewarePipeline().add(pass, { name: value as string }),
  },
});

optionCases<RegisterOptions>('RegisterOptions', {
  override: {
    kind: 'boolean',
    control: true,
    accept: ['false', 'undefined'],
    build: (value) => new ServiceRegistry().register('cap', {}, { override: value as boolean }),
  },
  multi: {
    kind: 'boolean',
    control: true,
    accept: ['false', 'undefined'],
    build: (value) => new ServiceRegistry().register('cap', {}, { multi: value as boolean }),
  },
});

const groups = (members: RouteMiddlewareGroups): void =>
  route({ handler, middlewareGroups: members });

optionCases<RouteDefinition>('RouteDefinition', {
  handler: {
    kind: 'func',
    control: handler,
    errorClass: RouteRegistrationError,
    build: (value) => route({ handler: value as RouteDefinition['handler'] }),
  },
  middleware: {
    // A present member is read as required, so `undefined` is refused too.
    kind: 'functionList',
    control: [pass],
    errorClass: RouteRegistrationError,
    build: (value) => route({ handler, middleware: value as readonly MiddlewareFunction[] }),
  },
  middlewareGroups: {
    kind: 'object',
    control: { groups: { admin: [pass] }, select: () => [] },
    accept: ['undefined'],
    refuseAlso: ['empty record', 'class instance', 'marked invalid key', 'marked record'],
    errorClass: RouteRegistrationError,
    build: (value) => route({ handler, middlewareGroups: value as RouteMiddlewareGroups }),
  },
  schema: {
    skip: 'read by the OpenAPI and response-schema readers, which judge the schema itself',
  },
  name: {
    kind: 'text',
    control: 'users.show',
    accept: ['undefined', 'path with control character'],
    errorClass: RouteRegistrationError,
    build: (value) => route({ handler, name: value as string }),
  },
  version: {
    kind: 'text',
    control: 'v1',
    accept: ['undefined', 'path with control character'],
    errorClass: RouteRegistrationError,
    build: (value) => route({ handler, version: value as string }),
  },
  maxBodyBytes: {
    // A present member is read as required, so `undefined` is refused too. The
    // bound is a safe integer from 1, so zero, negative and fraction are refused
    // even though a plain number check accepts them.
    kind: 'number',
    control: 1024,
    refuseAlso: ['zero', 'negative', 'fraction'],
    errorClass: RouteRegistrationError,
    build: (value) => route({ handler, maxBodyBytes: value as number }),
  },
});

optionCases<RouteMiddlewareGroups>('RouteMiddlewareGroups', {
  groups: {
    kind: 'record',
    control: { admin: [pass] },
    errorClass: RouteRegistrationError,
    build: (value) =>
      groups({ groups: value as RouteMiddlewareGroups['groups'], select: () => [] }),
  },
  select: {
    kind: 'func',
    control: () => [],
    errorClass: RouteRegistrationError,
    build: (value) => groups({ groups: {}, select: value as RouteMiddlewareGroups['select'] }),
  },
});

optionCases<EnvVarSpec>('EnvVarSpec', {
  required: {
    kind: 'boolean',
    control: true,
    accept: ['false', 'undefined'],
    build: (value) =>
      startWith((ctx) => ctx.environment.validate({ VAR: { required: value as boolean } }), {
        VAR: 'set',
      }),
  },
  type: {
    kind: 'oneOf',
    control: 'string',
    accept: ['undefined'],
    build: (value) =>
      startWith(
        (ctx) => ctx.environment.validate({ VAR: { type: value } as unknown as EnvVarSpec }),
        {
          VAR: 'set',
        },
      ),
  },
  default: {
    // Any string is a default, an empty one included; a number must be finite.
    kind: 'text',
    control: 'fallback',
    accept: [
      'undefined',
      'zero',
      'negative',
      'fraction',
      'one',
      'true',
      'false',
      'numeric text',
      'true text',
      'false text',
      'marked text',
      'empty text',
      'blank text',
      'text with trailing format character',
      'path with control character',
    ],
    build: (value) =>
      startWith((ctx) => ctx.environment.validate({ VAR: { default: value as string } }), {
        VAR: 'set',
      }),
  },
});

optionCases<HealthIndicatorOptions>('HealthIndicatorOptions', {
  readiness: {
    kind: 'boolean',
    control: false,
    accept: ['true', 'undefined'],
    build: (value) =>
      startWith((ctx) =>
        ctx.health.register('db', () => Promise.resolve({ status: 'up' }), {
          readiness: value as boolean,
        }),
      ),
  },
});

const metric = (config: MetricConfig): Promise<void> =>
  startWith((ctx) => ctx.metrics.register('requests_total', config));

optionCases<MetricConfig>('MetricConfig', {
  type: {
    kind: 'oneOf',
    control: 'counter',
    build: (value) => metric({ type: value as MetricConfig['type'], help: 'Requests' }),
  },
  help: {
    skip: 'a description the metric plugin writes as its Prometheus HELP line',
  },
  labels: {
    kind: 'textList',
    control: ['route'],
    accept: ['undefined'],
    build: (value) => metric({ type: 'counter', help: 'Requests', labels: value as string[] }),
  },
  buckets: {
    kind: 'numberList',
    control: [0.1, 1, 10],
    accept: ['undefined'],
    build: (value) => metric({ type: 'histogram', help: 'Latency', buckets: value as number[] }),
  },
});

describe('options objects', () => {
  const registering = (body: (ctx: IPluginContext, value: never) => void) => (value: unknown) =>
    startWith((ctx) => body(ctx, value as never));
  const up = (): Promise<{ status: 'up' }> => Promise.resolve({ status: 'up' });
  const surfaces: ReadonlyArray<
    readonly [name: string, optional: boolean, build: (value: unknown) => unknown]
  > = [
    ['createApplication', true, (value) => createApplication(value as ApplicationOptions)],
    ['start', true, (value) => start(value as StartOptions)],
    ['middleware.add', true, (value) => new MiddlewarePipeline().add(pass, value as never)],
    ['services.register', true, (value) => new ServiceRegistry().register('c', {}, value as never)],
    ['health.register', true, registering((ctx, value) => ctx.health.register('db', up, value))],
    ['metrics.register', false, registering((ctx, value) => ctx.metrics.register('m', value))],
    [
      'environment.validate entry',
      false,
      registering((ctx, value) => ctx.environment.validate({ VAR: value })),
    ],
    ['register', false, (value) => createApplication().register(value as IPlugin)],
  ];
  for (const [name, optional, build] of surfaces) {
    it(`${name} refuses every value that is no options object`, async () => {
      for (const { label, make } of refusedValues('object', optional ? ['undefined'] : [])) {
        const value = make();
        if (value instanceof Promise) void value.catch(() => undefined);
        const result = await outcome(() => build(value));
        expect(result.ok, label).toBe(false);
        if (!result.ok) expect(result.error.message, label).toContain('must be an options object');
      }
    });
  }

  it('a route refuses every value that is neither a handler nor a definition', () => {
    for (const { label, make } of refusedValues('object', ['function'])) {
      const value = make();
      if (value instanceof Promise) void value.catch(() => undefined);
      expect(() => new Router().get('/x', value as RouteDefinition), label).toThrow(
        RouteRegistrationError,
      );
    }
  });
});

describe('a plugin is received through one gate', () => {
  it.each([
    {
      label: 'an object without a register method',
      make: (): unknown => ({ name: 'empty', version: '1.0.0' }),
    },
    {
      label: 'a register member that is undefined',
      make: (): unknown => ({ name: 'u', version: '1.0.0', register: undefined }),
    },
    {
      label: 'a register member that is null',
      make: (): unknown => ({ name: 'n', version: '1.0.0', register: null }),
    },
    {
      label: 'a register member that is text',
      make: (): unknown => ({ name: 't', version: '1.0.0', register: 'nope' }),
    },
    {
      label: 'a register member that is a number',
      make: (): unknown => ({ name: 'i', version: '1.0.0', register: 42 }),
    },
    {
      label: 'a register member that is a promise',
      make: (): unknown => ({
        name: 'p',
        version: '1.0.0',
        register: Promise.resolve(),
      }),
    },
  ])('refuses $label, naming plugin.register, at both ways a plugin gets in', ({ make }) => {
    const plugin = make() as IPlugin;
    // `createApplication({ plugins })` and a later `register()` call both
    // reach the one gate, before the application is started at all.
    expect(() => createApplication().register(plugin)).toThrow('plugin.register');
    expect(() => createApplication({ plugins: [plugin] })).toThrow('plugin.register');
  });

  it('runs a plugin that is a function carrying register, and refuses a plugin factory not called', async () => {
    let registered = 0;
    const callable = Object.assign(function callable(): void {}, {
      version: '1.0.0',
      register: () => {
        registered += 1;
      },
    });
    const app = createApplication({ plugins: [runtimePlugin(), callable] });
    await app.start();
    await app.stop();
    expect(registered).toBe(1);
    expect(() => createApplication({ plugins: [(() => callable) as never] })).toThrow("'plugin'");
  });

  it('keeps a class instance whose register is inherited working, and serves a request', async () => {
    class InheritedRegisterPlugin implements IPlugin {
      readonly name = 'inherited-register';
      readonly version = '1.0.0';
      register(ctx: IPluginContext): void {
        ctx.router.get('/inherited', {
          handler: (ctx: IRequestContext) => ctx.response.text('served'),
        });
      }
    }
    class Sub extends InheritedRegisterPlugin {}

    const app = createApplication({ plugins: [runtimePlugin(), new Sub()] });
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: 'http://localhost/inherited' });
      expect(response.body).toBe('served');
    } finally {
      await app.stop();
    }
  });
});

it('takes an Infinity bucket and refuses a negative one', async () => {
  const buckets = (last: number): Promise<void> =>
    metric({ type: 'histogram', help: 'Latency', buckets: [0, 1, last] });
  await expect(buckets(Infinity)).resolves.toBeUndefined();
  await expect(buckets(-1)).rejects.toThrow('config.buckets[2]');
});
