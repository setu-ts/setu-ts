/**
 * The runtime's option values, read through the shared checks.
 *
 * Every options interface the runtime receives has a table here: each member
 * names the check that reads it, the odd values it accepts beyond that check's
 * own, and one accepted control. A member that gets no check says why. Each
 * refused value is built at the real surface, and the refusal must name the
 * member and must not carry the value's contents.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { IHttpAdapter, IRuntimeServices, OptionChecks } from '@setu-ts/common';

import type { DnsResolverOptions, GuardedFetchOptions, IDnsResolver } from '@setu-ts/common';

import { RuntimePlugin } from '../../src/plugin/runtime-plugin.ts';
import type { RuntimeOptions } from '../../src/plugin/runtime-plugin.ts';
import { readHttpAdapterFactories } from '../../src/adapters/shared/adapter-options.ts';
import type {
  HttpAdapterFactories,
  Http2TlsOptions,
  HttpAdapterOptions,
} from '../../src/adapters/shared/adapter-options.ts';
import { parseDnsResolverOptions } from '../../src/adapters/shared/dns-server-options.ts';
import { resolveGuardedFetchOptions } from '../../src/adapters/shared/guarded-fetch.ts';
import { BunHttpAdapter } from '../../src/adapters/bun/bun-http-adapter.ts';
import { DenoHttpAdapter } from '../../src/adapters/deno/deno-http-adapter.ts';
import { NodeHttpAdapter } from '../../src/adapters/node/node-http-adapter.ts';
import { CloudflareWorkersHttpAdapter } from '../../src/adapters/workers/cf-http-adapter.ts';
import { createRuntimeServices } from '../../src/adapters/shared/runtime-services-factory.ts';
import type {
  CreateRuntimeServicesOptions,
  RuntimeAdapterFactories,
} from '../../src/adapters/shared/runtime-services-factory.ts';
import { createCloudflareRuntimeServices } from '../../src/adapters/workers/cf-runtime.ts';
import type { CloudflareRuntimeOptions } from '../../src/adapters/workers/cf-runtime.ts';
import { createWebWorkerHost } from '../../src/adapters/shared/web-worker-host.ts';
import type { WebWorkerHostOptions } from '../../src/adapters/shared/web-worker-host.ts';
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
  /** Builds the runtime surface with the member set to a value. */
  readonly build: (value: unknown) => unknown;
  /** Labels of odd values this member accepts beyond its check's own. */
  readonly accept?: readonly string[];
  /** Labels among a check's accepted values that this member refuses anyway. */
  readonly refuseAlso?: readonly string[];
  /** Labels whose refusal quotes the received text, beyond the ones that always may. */
  readonly echoes?: readonly string[];
}

type Case = Checked | Skipped;

/** Odd values whose refusal message names a key or a grammar and may echo it. */
const ECHOES_CONTENT = new Set(['marked record', 'marked invalid key']);

/** Runs a build and reports whether it succeeded, keeping a thrown error. */
function outcome(
  build: () => unknown,
): { readonly ok: true } | { readonly ok: false; readonly error: Error } {
  try {
    build();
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
        it('builds with an accepted control', () => {
          expect(outcome(() => c.build(c.control))).toEqual({ ok: true });
        });
        const refused = [
          ...refusedValues(c.kind, c.accept),
          ...oddValues.filter(({ label }) => c.refuseAlso?.includes(label) === true),
        ];
        for (const { label, make } of refused) {
          it(`refuses ${label}`, () => {
            const value = make();
            // The checks inspect a value without taking ownership of its promise.
            if (value instanceof Promise) void value.catch(() => undefined);
            const result = outcome(() => c.build(value));
            expect(result.ok).toBe(false);
            if (result.ok) return;
            // The name may be qualified (`httpAdapters.node`, `http2.key`).
            expect(result.error.message).toContain(member);
            if (!ECHOES_CONTENT.has(label) && c.echoes?.includes(label) !== true) {
              expect(result.error.message).not.toContain(ODD_VALUE_MARKER);
            }
          });
        }
      });
    }
  });
}

const services = (): IRuntimeServices =>
  ({ platform: () => 'node' }) as unknown as IRuntimeServices;
const adapter = (): IHttpAdapter => ({}) as IHttpAdapter;
const PEM = '-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n';

/** Builds every exported adapter, and `RuntimePlugin` too: all must accept, or all refuse. */
function everywhere(options: HttpAdapterOptions, plugin = true): void {
  const results = [
    ...(plugin ? [() => RuntimePlugin(options)] : []),
    () => new NodeHttpAdapter(undefined, undefined, options),
    () => new DenoHttpAdapter(undefined, options),
    () => new BunHttpAdapter(undefined, options),
    () => new CloudflareWorkersHttpAdapter(undefined, options),
  ].map(outcome);
  const messages = results.map((result) => (result.ok ? 'accepted' : result.error.message));
  if (results.every((result) => result.ok)) return;
  expect(messages).not.toContain('accepted');
  throw new Error(messages.join('\n'));
}

optionCases<RuntimeOptions>('RuntimeOptions', {
  platform: {
    kind: 'oneOf',
    control: 'node',
    accept: ['undefined'],
    build: (value) => RuntimePlugin({ platform: value } as RuntimeOptions),
  },
  adapters: {
    kind: 'object',
    control: { node: services },
    accept: ['undefined'],
    build: (value) => RuntimePlugin({ adapters: value } as RuntimeOptions),
  },
  httpAdapters: {
    kind: 'object',
    control: { node: adapter },
    accept: ['undefined'],
    build: (value) => RuntimePlugin({ httpAdapters: value } as RuntimeOptions),
  },
  env: {
    // The platform owns the binding names: any object is accepted.
    kind: 'object',
    control: { VAR: 'x' },
    accept: ['undefined'],
    build: (value) => RuntimePlugin({ env: value as Readonly<Record<string, unknown>> }),
  },
  waitUntil: {
    kind: 'func',
    control: () => undefined,
    accept: ['undefined'],
    build: (value) =>
      RuntimePlugin({ waitUntil: value as NonNullable<RuntimeOptions['waitUntil']> }),
  },
  maxBodyBytes: {
    kind: 'number',
    control: 1024,
    accept: ['undefined', 'zero', 'one'],
    refuseAlso: ['negative', 'fraction'],
    build: (value) => RuntimePlugin({ maxBodyBytes: value as number }),
  },
  http2: {
    // `true` or `{ key, cert }`; every other value is refused.
    kind: 'oneOf',
    control: true,
    accept: ['undefined', 'true'],
    build: (value) => RuntimePlugin({ http2: value as true | Http2TlsOptions }),
  },
});

optionCases<RuntimeAdapterFactories>('RuntimeAdapterFactories', {
  deno: {
    kind: 'func',
    control: services,
    accept: ['undefined'],
    build: (value) => RuntimePlugin({ adapters: { deno: value } as RuntimeAdapterFactories }),
  },
  node: {
    kind: 'func',
    control: services,
    accept: ['undefined'],
    build: (value) => RuntimePlugin({ adapters: { node: value } as RuntimeAdapterFactories }),
  },
  bun: {
    kind: 'func',
    control: services,
    accept: ['undefined'],
    build: (value) => RuntimePlugin({ adapters: { bun: value } as RuntimeAdapterFactories }),
  },
  'cloudflare-workers': {
    kind: 'func',
    control: services,
    accept: ['undefined'],
    build: (value) =>
      RuntimePlugin({ adapters: { 'cloudflare-workers': value } as RuntimeAdapterFactories }),
  },
});

optionCases<HttpAdapterFactories>('HttpAdapterFactories', {
  deno: {
    kind: 'func',
    control: adapter,
    accept: ['undefined'],
    build: (value) => RuntimePlugin({ httpAdapters: { deno: value } as HttpAdapterFactories }),
  },
  node: {
    kind: 'func',
    control: adapter,
    accept: ['undefined'],
    build: (value) => RuntimePlugin({ httpAdapters: { node: value } as HttpAdapterFactories }),
  },
  bun: {
    kind: 'func',
    control: adapter,
    accept: ['undefined'],
    build: (value) => RuntimePlugin({ httpAdapters: { bun: value } as HttpAdapterFactories }),
  },
  'cloudflare-workers': {
    kind: 'func',
    control: adapter,
    accept: ['undefined'],
    build: (value) =>
      RuntimePlugin({ httpAdapters: { 'cloudflare-workers': value } as HttpAdapterFactories }),
  },
});

optionCases<Http2TlsOptions>('Http2TlsOptions', {
  key: {
    // An existing check reads it: non-empty PEM text, a trailing newline included.
    kind: 'text',
    control: PEM,
    accept: [
      'blank text',
      'numeric text',
      'true text',
      'false text',
      'marked text',
      'text with trailing format character',
      'path with control character',
    ],
    build: (value) => RuntimePlugin({ http2: { key: value as string, cert: PEM } }),
  },
  cert: {
    kind: 'text',
    control: PEM,
    accept: [
      'blank text',
      'numeric text',
      'true text',
      'false text',
      'marked text',
      'text with trailing format character',
      'path with control character',
    ],
    build: (value) => RuntimePlugin({ http2: { key: PEM, cert: value as string } }),
  },
});

optionCases<HttpAdapterOptions>('HttpAdapterOptions', {
  maxBodyBytes: {
    kind: 'number',
    control: 0,
    accept: ['undefined', 'zero', 'one'],
    refuseAlso: ['negative', 'fraction'],
    build: (value) => everywhere({ maxBodyBytes: value as number }),
  },
  reportError: {
    kind: 'func',
    control: () => undefined,
    accept: ['undefined'],
    // `RuntimePlugin` has no such option: it gives its adapter a reporter itself.
    build: (value) =>
      everywhere({ reportError: value as NonNullable<HttpAdapterOptions['reportError']> }, false),
  },
  http2: {
    kind: 'oneOf',
    control: { key: PEM, cert: PEM },
    accept: ['undefined', 'true'],
    build: (value) => everywhere({ http2: value as true | Http2TlsOptions }),
  },
});

optionCases<CreateRuntimeServicesOptions>('CreateRuntimeServicesOptions', {
  platform: {
    kind: 'oneOf',
    control: 'node',
    accept: ['undefined'],
    build: (value) => createRuntimeServices({ platform: value as 'node' }),
  },
  adapters: {
    kind: 'object',
    control: { node: services },
    accept: ['undefined'],
    build: (value) =>
      createRuntimeServices({ platform: 'node', adapters: value } as CreateRuntimeServicesOptions),
  },
  env: {
    // The platform owns the binding names: any object is accepted.
    kind: 'object',
    control: { VAR: 'x' },
    accept: ['undefined'],
    build: (value) => createRuntimeServices({ env: value as Readonly<Record<string, unknown>> }),
  },
  waitUntil: {
    kind: 'func',
    control: () => undefined,
    accept: ['undefined'],
    build: (value) =>
      createRuntimeServices({
        waitUntil: value as NonNullable<CreateRuntimeServicesOptions['waitUntil']>,
      }),
  },
});

optionCases<CloudflareRuntimeOptions>('CloudflareRuntimeOptions', {
  env: {
    // The platform owns the binding names: any object is accepted.
    kind: 'object',
    control: { VAR: 'x' },
    accept: ['undefined'],
    build: (value) => createCloudflareRuntimeServices({ env: value } as CloudflareRuntimeOptions),
  },
  waitUntil: {
    kind: 'func',
    control: () => undefined,
    accept: ['undefined'],
    build: (value) =>
      createCloudflareRuntimeServices({
        waitUntil: value as NonNullable<CloudflareRuntimeOptions['waitUntil']>,
      }),
  },
});

optionCases<WebWorkerHostOptions>('WebWorkerHostOptions', {
  exitEventName: {
    kind: 'text',
    control: 'close',
    accept: ['undefined', 'path with control character'],
    build: (value) => createWebWorkerHost({}, { exitEventName: value as string }),
  },
});

// `readHttpAdapterFactories` is exercised directly too: `RuntimePlugin` reads it
// only through its own option.
describe('readHttpAdapterFactories', () => {
  it('keeps an absent platform absent and a present factory as given', () => {
    const read = readHttpAdapterFactories({ node: adapter });
    expect(read).toEqual({ node: adapter });
    expect(Object.keys(read ?? {})).toEqual(['node']);
    expect(readHttpAdapterFactories(undefined)).toBeUndefined();
  });

  it('refuses a factory that is not a function, naming the platform', () => {
    expect(() => readHttpAdapterFactories({ bun: 'x' as unknown as () => IHttpAdapter })).toThrow(
      "runtime: 'httpAdapters.bun' must be a function; received a string.",
    );
    expect(() =>
      readHttpAdapterFactories({ 'cloudflare-workers': null as unknown as () => IHttpAdapter }),
    ).toThrow("'httpAdapters.cloudflare-workers' must be a function");
  });
});

const dns = (options: object): unknown =>
  parseDnsResolverOptions({ servers: ['1.1.1.1'], timeoutMs: 0, ...options });

optionCases<DnsResolverOptions>('DnsResolverOptions', {
  servers: {
    kind: 'textList',
    control: ['1.1.1.1', '[::1]:5353'],
    // A name server address is no secret: the refusal quotes the entry.
    refuseAlso: ['empty list', 'marked list'],
    echoes: ['marked list', 'marked invalid entry'],
    build: (value) => dns({ servers: value }),
  },
  timeoutMs: {
    kind: 'number',
    control: 1000,
    accept: ['zero', 'one'],
    refuseAlso: ['negative', 'fraction'],
    build: (value) => dns({ timeoutMs: value }),
  },
});

const resolver: IDnsResolver = {
  resolveHost: () => Promise.resolve([]),
  resolveSrv: () => Promise.resolve([]),
};
const bytes = {
  kind: 'number',
  control: 1024,
  accept: ['undefined', 'one'],
  refuseAlso: ['zero', 'negative', 'fraction'],
} as const;
const guarded = (option: string) => (value: unknown) =>
  resolveGuardedFetchOptions({ [option]: value });

optionCases<GuardedFetchOptions>('GuardedFetchOptions', {
  trustedOrigins: {
    kind: 'textList',
    control: ['https://internal.example'],
    accept: ['undefined'],
    build: guarded('trustedOrigins'),
  },
  timeoutMs: { ...bytes, build: guarded('timeoutMs') },
  maxResponseBytes: { ...bytes, build: guarded('maxResponseBytes') },
  maxRequestBytes: { ...bytes, build: guarded('maxRequestBytes') },
  resolver: {
    // An object without `resolveHost` is refused by the name of that method.
    kind: 'object',
    control: resolver,
    accept: ['undefined'],
    refuseAlso: ['empty record', 'class instance', 'marked invalid key', 'marked record'],
    build: guarded('resolver'),
  },
});

describe('options objects', () => {
  const surfaces: ReadonlyArray<
    readonly [name: string, optional: boolean, build: (value: never) => unknown]
  > = [
    ['RuntimePlugin', true, (value) => RuntimePlugin(value)],
    ['createRuntimeServices', true, (value) => createRuntimeServices(value)],
    ['createCloudflareRuntimeServices', true, (value) => createCloudflareRuntimeServices(value)],
    ['createWebWorkerHost', true, (value) => createWebWorkerHost({}, value)],
    ['NodeHttpAdapter', true, (value) => new NodeHttpAdapter(undefined, undefined, value)],
    ['DenoHttpAdapter', true, (value) => new DenoHttpAdapter(undefined, value)],
    ['BunHttpAdapter', true, (value) => new BunHttpAdapter(undefined, value)],
    [
      'CloudflareWorkersHttpAdapter',
      true,
      (value) => new CloudflareWorkersHttpAdapter(undefined, value),
    ],
    ['createGuardedFetch', true, (value) => resolveGuardedFetchOptions(value)],
    ['createDnsResolver', false, (value) => parseDnsResolverOptions(value)],
  ];
  for (const [name, optional, build] of surfaces) {
    it(`${name} refuses every value that is no options object`, () => {
      for (const { label, make } of refusedValues('object', optional ? ['undefined'] : [])) {
        const value = make();
        if (value instanceof Promise) void value.catch(() => undefined);
        const result = outcome(() => build(value as never));
        expect(result.ok, label).toBe(false);
        if (!result.ok) expect(result.error.message, label).toContain('must be an options object');
      }
    });
  }
});
