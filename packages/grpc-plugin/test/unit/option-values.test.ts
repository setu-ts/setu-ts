/**
 * Option values of the gRPC plugin: every member of its options interface,
 * checked with the shared fixture of odd values where the plugin and the
 * service each receive them, then the changed rules at the surface an
 * application uses.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import type { OptionChecks } from '@setu-ts/common';

import type { GrpcPluginOptions } from '../../src/interfaces/index.ts';
import { GrpcPlugin } from '../../src/plugin/grpc-plugin.ts';
import { resolveOptions } from '../../src/plugin/resolve-options.ts';
import { normalizeBasePath } from '../../src/transports/rpc-dispatcher.ts';
import { EmbeddedDescriptors } from '../../src/descriptors/embedded-descriptors.ts';
import { GrpcService } from '../../src/services/grpc-service.ts';
import { createFakeConnectRuntime } from '../fixtures/fake-connect-runtime.ts';
import type { FakeConnectRuntime } from '../fixtures/fake-connect-runtime.ts';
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

/** Every member of one options interface has an entry, under its own name. */
type Entries<T> = Record<keyof Required<T>, Entry>;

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
      const named = new RegExp(`(^|[^A-Za-z0-9_])${name.replace(/\./g, '\\.')}([^A-Za-z0-9_]|$)`);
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

const interceptor = (): ((next: never) => unknown) => () => undefined;

const options = {
  basePath: { skip: 'any text is legal; a named test refuses other values' },
  reflection: optional('boolean', false),
  health: optional('boolean', false),
  services: {
    skip: 'a list of injected service definitions; its list-ness has a named test',
  },
  connectModule: { skip: 'an injected Connect runtime module, passed through as supplied' },
  interceptors: optional('functionList', [interceptor()]),
  clientInterceptors: {
    skip: 'validateInterceptors refuses a value that is not a list of functions',
  },
  readMaxBytes: {
    skip: 'the plugin refuses a readMaxBytes that is not an integer from 1 to 4294967295',
  },
  serve: {
    skip: 'the plugin refuses a serve that is not a boolean',
  },
  clients: optional('record', { billing: {} }),
} satisfies Entries<GrpcPluginOptions>;

// The plugin refuses when it is called; the exported service refuses the same
// values when it is built directly.
checkOptions('GrpcPluginOptions (GrpcPlugin)', options, (name, value) => {
  GrpcPlugin({ [name]: value } as GrpcPluginOptions);
});

const HEALTH = 'grpc.health.v1.Health';
const REFLECTION = 'grpc.reflection.v1.ServerReflection';

function runtimeWith(): FakeConnectRuntime {
  return createFakeConnectRuntime({
    services: [
      { kind: 'service', typeName: HEALTH, methods: [{ name: 'Check' }] },
      { kind: 'service', typeName: REFLECTION, methods: [{ name: 'ServerReflectionInfo' }] },
    ],
  });
}

/** A service built directly over a fake Connect runtime that knows both built-in services. */
function buildService(options: GrpcPluginOptions): {
  service: GrpcService;
  runtime: FakeConnectRuntime;
} {
  const runtime = runtimeWith();
  const service = new GrpcService({
    connectRuntime: runtime,
    embeddedDescriptors: EmbeddedDescriptors,
    options,
    healthService: undefined,
  });
  return { service, runtime };
}

checkOptions('GrpcPluginOptions (GrpcService)', options, (name, value) => {
  buildService({ [name]: value } as GrpcPluginOptions);
});

describe('reflection and health', () => {
  it("refuses 'false' given as text for either, when the plugin is called", () => {
    for (const name of ['reflection', 'health'] as const) {
      expect(() => GrpcPlugin({ [name]: 'false' as never })).toThrow(
        new TypeError(
          `grpc-plugin: '${name}' must be a boolean; received a string. Convert environment text yourself, for example value === 'true'.`,
        ),
      );
      expect(() => GrpcPlugin({ [name]: null as never })).toThrow(TypeError);
      // Control
      expect(() => GrpcPlugin({ [name]: false })).not.toThrow();
    }
  });

  it('serves health by default, and each built-in service as it is switched', () => {
    // Health alone by default: reflection lists every service to any caller.
    const byDefault = buildService({});
    byDefault.service.claims(new Request('http://x/'));
    expect(byDefault.runtime.revived).toHaveLength(1);

    const both = buildService({ reflection: true });
    both.service.claims(new Request('http://x/'));
    expect(both.runtime.revived).toHaveLength(2);

    const off = buildService({ reflection: false, health: false });
    off.service.claims(new Request('http://x/'));
    expect(off.runtime.revived).toEqual([]);
    expect(off.service.claims(new Request(`http://x/${REFLECTION}/ServerReflectionInfo`))).toBe(
      false,
    );

    const reflectionOnly = buildService({ health: false, reflection: true });
    reflectionOnly.service.claims(new Request('http://x/'));
    expect(reflectionOnly.runtime.revived).toHaveLength(1);
  });
});

describe('interceptors', () => {
  it('refuses a value that is not a list of functions, naming the entry', () => {
    expect(() => GrpcPlugin({ interceptors: 'logging' as never })).toThrow(
      new TypeError(
        "grpc-plugin: 'interceptors' must be a list of functions; received a string. For one entry, use [value].",
      ),
    );
    expect(() => GrpcPlugin({ interceptors: [() => undefined, 7] as never })).toThrow(
      new TypeError(
        "grpc-plugin: 'interceptors[1]' must be a function; received a number. For one entry, use [value].",
      ),
    );
    // Control: left out and an empty list construct.
    expect(() => GrpcPlugin({})).not.toThrow();
    expect(() => GrpcPlugin({ interceptors: [] })).not.toThrow();
  });

  it('hands the checked list to the Connect router', () => {
    const first = interceptor();
    const second = interceptor();
    const { service, runtime } = buildService({ interceptors: [first, second] });
    service.claims(new Request('http://x/'));
    expect(runtime.routerOptions).toHaveLength(1);
    expect(runtime.routerOptions[0]?.interceptors).toEqual([first, second]);
    const plain = buildService({});
    plain.service.claims(new Request('http://x/'));
    expect(plain.runtime.routerOptions[0]?.interceptors).toBeUndefined();
  });
});

describe('basePath', () => {
  it('refuses a base path that is not text', () => {
    for (const value of [null, 7, true, ['/grpc'], {}]) {
      expect(() => GrpcPlugin({ basePath: value as never })).toThrow(
        /^grpc-plugin: 'basePath' must be text/,
      );
      expect(() => buildService({ basePath: value as never })).toThrow(TypeError);
    }
    // Control: the root and a prefix both construct, and the root is the default.
    expect(resolveOptions({}).basePath).toBeUndefined();
    expect(resolveOptions({ basePath: '/grpc' }).basePath).toBe('/grpc');
  });

  it('adds a missing leading slash and reads empty text as the root', () => {
    const at = (basePath: string, url: string): boolean =>
      buildService({ basePath, health: false, reflection: false }).service.claims(new Request(url));
    expect(at('grpc', 'http://x/grpc/pkg.Svc/Method')).toBe(true);
    expect(at('grpc', 'http://x/pkg.Svc/Method')).toBe(false);
    // At the root only registered procedures are claimed, so read the option back.
    expect(normalizeBasePath(resolveOptions({ basePath: '' }).basePath)).toBe('');
  });

  it('serves under the base path a directly built service was given', () => {
    const { service } = buildService({ basePath: '/api/grpc', health: false, reflection: false });
    expect(service.claims(new Request('http://x/api/grpc/pkg.Svc/Method'))).toBe(true);
    expect(service.claims(new Request('http://x/other/pkg.Svc/Method'))).toBe(false);
  });
});

describe('services and clients', () => {
  it('refuses services that are not a list', () => {
    for (const value of [null, 'svc', 7]) {
      expect(() => GrpcPlugin({ services: value as never })).toThrow(
        new TypeError("grpc-plugin: 'services' must be a list."),
      );
    }
    expect(() => GrpcPlugin({ services: [] })).not.toThrow();
  });

  it('refuses clients that are null or not a plain record', () => {
    expect(() => GrpcPlugin({ clients: null as never })).toThrow(
      new TypeError(
        "grpc-plugin: 'clients' must be a plain object with non-empty text keys with clean edges; received null. Supply an object literal or a null-prototype record.",
      ),
    );
    expect(() => GrpcPlugin({ clients: 'billing' as never })).toThrow(
      /'clients' must be a plain object/,
    );
    expect(() => GrpcPlugin({ clients: new Map() as never })).toThrow(TypeError);
    // Control: left out, an empty record, and an entry with its own options construct.
    expect(() => GrpcPlugin({})).not.toThrow();
    expect(() => GrpcPlugin({ clients: {} })).not.toThrow();
    expect(() =>
      GrpcPlugin({ clients: { billing: { basePath: '/grpc', timeoutMs: 2 } } }),
    ).not.toThrow();
  });

  it('refuses the same values in a directly built GrpcService', () => {
    expect(() => buildService({ reflection: 'false' as never })).toThrow(TypeError);
    expect(() => buildService({ interceptors: [1] as never })).toThrow(/'interceptors\[0\]'/);
    expect(() => buildService({ clients: null as never })).toThrow(TypeError);
  });
});

/** Calls that take an options object, given the value in its place. */
const objectReaders: Readonly<Record<string, (value: never) => unknown>> = {
  GrpcPlugin: (value) => GrpcPlugin(value),
  GrpcService: (value) => buildService(value),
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

it('reads every option once', () => {
  const values: Required<GrpcPluginOptions> = {
    basePath: '/rpc',
    reflection: true,
    health: true,
    services: [],
    connectModule: {} as never,
    interceptors: [],
    clientInterceptors: [],
    readMaxBytes: 1024,
    serve: true,
    clients: {},
  };
  const reads: string[] = [];
  const options = new Proxy(values, {
    get: (target, key) => {
      if (Object.hasOwn(target, key)) reads.push(String(key));
      return Reflect.get(target, key) as unknown;
    },
  });
  const resolved = resolveOptions(options);
  expect(reads.toSorted()).toEqual(Object.keys(values).toSorted());
  expect(resolved).toEqual(values);
});
