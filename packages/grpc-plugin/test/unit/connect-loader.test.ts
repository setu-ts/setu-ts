import { readFileSync } from 'node:fs';
import { Code, ConnectError } from '@connectrpc/connect';
import { errorFromJson } from '@connectrpc/connect/protocol-connect';
import { findTrailerError } from '@connectrpc/connect/protocol-grpc';
/**
 * Unit tests for the Connect runtime loader: the pure `adaptConnectModule`
 * adapter and the per-specifier failure branches of `loadConnectModule`, driven
 * through the injected per-key importers so no network is required.
 *
 * The final test asserts each DEFAULT importer's source is a literal
 * `import('…')` of the bare package. That is the replacement for the old
 * assertion that only checked `String(defaultImporter)` contained `import(` — a
 * stringified non-literal `import(specifier)` also contains `import(`, so the
 * old test passed while the published artifact lost the dependency (X7-3). The
 * literal-argument property is what static analysis can see.
 */

import { describe, expect, it, vi } from 'vitest';
import { importConnectNode } from '../../src/client/connect-node-loader.ts';
import {
  adaptConnectModule,
  type ConnectImporters,
  type ConnectModuleLike,
  loadConnectModule,
} from '../../src/transports/connect-loader.ts';
import { GrpcDescriptorError, GrpcRuntimeLoadError } from '../../src/errors/grpc-errors.ts';
import { fakeFile, fakeService } from '../fixtures/fake-connect-runtime.ts';
import type { FileRegistryLike } from '../../src/interfaces/connect-runtime.ts';

it('reads response metadata only from real Connect errors, for wire and non-wire answers', async () => {
  const runtime = await loadConnectModule();
  const headers = new Headers({ 'x-peer': 'draining' });
  const fallback = new ConnectError('HTTP 503', Code.Unavailable, headers);
  const wire = errorFromJson({}, headers, fallback);
  expect(runtime.errorMetadata(fallback)).toBe(fallback.metadata);
  expect(runtime.errorMetadata(wire)).toBe(wire.metadata);
  expect(runtime.errorMetadata(wire)?.get('x-peer')).toBe('draining');
  expect(
    runtime.errorMetadata(new ConnectError('other code', Code.Internal, headers))?.get('x-peer'),
  ).toBe('draining');
  expect(runtime.errorMetadata(new Error('reset'))).toBeUndefined();
  expect(runtime.errorMetadata({ metadata: headers })).toBeUndefined();
});

it('reads the real wire flag on trailer and JSON errors, never on HTTP-status or transport errors', async () => {
  const runtime = await loadConnectModule();
  const fallback = new ConnectError('HTTP 503', Code.Unavailable);
  const json = errorFromJson({}, new Headers(), fallback);
  const trailer = findTrailerError(new Headers({ 'grpc-status': '5', 'grpc-message': 'absent' }));
  expect(runtime.isWireError(json)).toBe(true);
  expect(runtime.isWireError(trailer)).toBe(true);
  expect(runtime.isWireError(fallback)).toBe(false);
  expect(runtime.isWireError(new Error('reset'))).toBe(false);
  expect(runtime.isWireError(Object.assign(new Error(), { isWireError: true }))).toBe(false);
});

it('reads the gRPC code from real Connect errors and nothing from anything else', async () => {
  // The client marks its rejections with the code this reads, so a plain
  // `Error` — or anything code-shaped that is not a Connect error — must read
  // as no code: the rejection then passes through unmarked.
  const runtime = await loadConnectModule();
  expect(runtime.errorCode(new ConnectError('no such order', Code.NotFound))).toBe(Code.NotFound);
  expect(runtime.errorCode(new ConnectError('down', Code.Unavailable))).toBe(Code.Unavailable);
  expect(runtime.errorCode(new ConnectError('invalid', Code.InvalidArgument))).toBe(
    Code.InvalidArgument,
  );
  expect(runtime.errorCode(new Error('reset'))).toBeUndefined();
  expect(runtime.errorCode(Object.assign(new Error('code-shaped'), { code: 5 }))).toBeUndefined();
  expect(runtime.errorCode({ code: 5 })).toBeUndefined();
  expect(runtime.errorCode(null)).toBeUndefined();
  expect(runtime.errorCode('down')).toBeUndefined();
});

/** Records every call the adapter makes into the fake modules. */
interface Calls {
  createConnectRouter: number;
  fromBinary: unknown[];
  toBinary: unknown[];
  createFileRegistry: unknown[];
}

function createFakeModules(overrides: { fromBinaryThrows?: boolean } = {}): {
  modules: ConnectModuleLike;
  calls: Calls;
} {
  const calls: Calls = {
    createConnectRouter: 0,
    fromBinary: [],
    toBinary: [],
    createFileRegistry: [],
  };

  const registry: FileRegistryLike = {
    files: [],
    getService: (name) => (name === 'pkg.Svc' ? fakeService('pkg.Svc') : undefined),
  };

  const modules: ConnectModuleLike = {
    connect: {
      createConnectRouter: () => {
        calls.createConnectRouter++;
        return { handlers: [], service: () => undefined };
      },
      createClient: (service, transport) => ({ service, transport }),
      ConnectError: FakeConnectError,
      Code: { Unavailable: 14, ResourceExhausted: 8 },
    },
    protobuf: {
      createFileRegistry: (fdSet) => {
        calls.createFileRegistry.push(fdSet);
        return registry;
      },
      fromBinary: (schema, bytes) => {
        calls.fromBinary.push({ schema, byteLength: bytes.length });
        if (overrides.fromBinaryThrows === true) {
          throw new Error('not a FileDescriptorSet');
        }
        return { decoded: true };
      },
      toBinary: (schema, message) => {
        calls.toBinary.push({ schema, message });
        return new Uint8Array([1, 2, 3]);
      },
    },
    wkt: {
      FileDescriptorSetSchema: 'FileDescriptorSetSchema',
      FileDescriptorProtoSchema: 'FileDescriptorProtoSchema',
    },
  };

  return { modules, calls };
}

describe('adaptConnectModule', () => {
  it('delegates createConnectRouter to the connect module', () => {
    const { modules, calls } = createFakeModules();
    adaptConnectModule(modules).createConnectRouter();
    expect(calls.createConnectRouter).toBe(1);
  });

  it('revives a descriptor set through fromBinary then createFileRegistry', () => {
    const { modules, calls } = createFakeModules();
    const runtime = adaptConnectModule(modules);
    const registry = runtime.reviveDescriptorSet(btoa('hello'));

    expect(calls.fromBinary).toEqual([{ schema: 'FileDescriptorSetSchema', byteLength: 5 }]);
    expect(calls.createFileRegistry).toEqual([{ decoded: true }]);
    expect(runtime.getService(registry, 'pkg.Svc')?.typeName).toBe('pkg.Svc');
    expect(runtime.getService(registry, 'absent.Svc')).toBeUndefined();
  });

  it('wraps a decode failure in GrpcDescriptorError, preserving the cause', () => {
    const { modules } = createFakeModules({ fromBinaryThrows: true });
    let thrown: unknown;
    try {
      adaptConnectModule(modules).reviveDescriptorSet(btoa('junk'));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(GrpcDescriptorError);
    expect((thrown as Error).message).toContain('FileDescriptorSet');
    expect((thrown as Error).cause).toBeInstanceOf(Error);
  });

  it('serializes a file descriptor with the FileDescriptorProto schema, not the Set schema', () => {
    const { modules, calls } = createFakeModules();
    const file = fakeFile('example/echo.proto');
    const bytes = adaptConnectModule(modules).serializeFileDescriptor(file);

    expect(bytes).toEqual(new Uint8Array([1, 2, 3]));
    expect(calls.toBinary).toEqual([{ schema: 'FileDescriptorProtoSchema', message: file.proto }]);
  });
});

describe('loadConnectModule', () => {
  /** The three specifiers in load order. */
  const SPECIFIERS = ['@connectrpc/connect', '@bufbuild/protobuf', '@bufbuild/protobuf/wkt'];

  /** The specifier each importer key loads, in load order. */
  const SPECIFIER_BY_KEY: Record<keyof ConnectImporters, string> = {
    connect: '@connectrpc/connect',
    protobuf: '@bufbuild/protobuf',
    wkt: '@bufbuild/protobuf/wkt',
  };

  /** Per-key importers that resolve every key except the one named. */
  function importersFailing(failing: string): Partial<ConnectImporters> {
    const { modules } = createFakeModules();
    const byKey: Record<keyof ConnectImporters, unknown> = {
      connect: modules.connect,
      protobuf: modules.protobuf,
      wkt: modules.wkt,
    };
    const importers: Partial<ConnectImporters> = {};
    for (const key of Object.keys(byKey) as Array<keyof ConnectImporters>) {
      const specifier = SPECIFIER_BY_KEY[key];
      importers[key] =
        specifier === failing
          ? () => Promise.reject(new Error(`Module not found: ${specifier}`))
          : () => Promise.resolve(byKey[key]);
    }
    return importers;
  }

  it('assembles a runtime when all three specifiers resolve', async () => {
    const runtime = await loadConnectModule(importersFailing('none'));
    expect(typeof runtime.createConnectRouter).toBe('function');
    expect(typeof runtime.handleUniversal).toBe('function');
    expect(typeof runtime.reviveDescriptorSet).toBe('function');
    expect(typeof runtime.getService).toBe('function');
    expect(typeof runtime.serializeFileDescriptor).toBe('function');
  });

  it('uses a per-key override in place of the default importer', async () => {
    // `connect` loads first, so a rejecting override for it surfaces before
    // any default importer runs — proving the override is wired in while
    // keeping the test hermetic.
    let thrown: unknown;
    try {
      await loadConnectModule({
        connect: () => Promise.reject(new Error('override-fail')),
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(GrpcRuntimeLoadError);
    const error = thrown as GrpcRuntimeLoadError;
    expect(error.specifier).toBe(SPECIFIER_BY_KEY.connect);
    expect((error.cause as Error).message).toBe('override-fail');
  });

  for (const specifier of SPECIFIERS) {
    it(`throws GrpcRuntimeLoadError naming '${specifier}' when it cannot be imported`, async () => {
      let thrown: unknown;
      try {
        await loadConnectModule(importersFailing(specifier));
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(GrpcRuntimeLoadError);
      const error = thrown as GrpcRuntimeLoadError;
      expect(error.specifier).toBe(specifier);
      expect(error.message).toContain(specifier);
      // The message must name all three package managers — a Bun project
      // must not be told to run a Deno command.
      expect(error.message).toContain('deno add npm:');
      expect(error.message).toContain('npm i ');
      expect(error.message).toContain('bun add ');
      expect(error.cause).toBeInstanceOf(Error);
    });
  }

  it('keeps each default specifier as a literal import() argument', () => {
    // The old assertion only checked that the stringified default importer
    // contained `import(` — and `(specifier) => import(specifier)` does,
    // which is exactly the shape JSR's static rewrite cannot see, so the
    // published artifact lost the dependency (X7-3). The property that
    // survives publish is that the argument is a quoted literal.
    for (const key of Object.keys(SPECIFIER_BY_KEY) as Array<keyof ConnectImporters>) {
      const source = readFileSync(
        new URL('../../src/transports/connect-loader.ts', import.meta.url),
        'utf8',
      );
      expect(source).toContain(`import('${SPECIFIER_BY_KEY[key]}')`);
    }
  });
});

describe('DEFAULT_IMPORTERS — the guarded imports (M113d §3.1)', () => {
  it('each default importer rejects with OptionalDependencyUnavailableError naming its specifier', async () => {
    const { DEFAULT_IMPORTERS } = await import('../../src/transports/connect-loader.ts');
    const cases: ReadonlyArray<[keyof typeof DEFAULT_IMPORTERS, string]> = [
      ['connect', '@connectrpc/connect'],
      ['protobuf', '@bufbuild/protobuf'],
      ['wkt', '@bufbuild/protobuf/wkt'],
    ];
    for (const [key, specifier] of cases) {
      vi.doMock(specifier, () => {
        throw new Error('Cannot find package');
      });
      try {
        let caught: unknown;
        try {
          await DEFAULT_IMPORTERS[key]();
        } catch (error) {
          caught = error;
        }
        const loadError = caught as Error & { dependency: string; cause: unknown };
        expect(loadError.name).toBe('OptionalDependencyUnavailableError');
        expect(loadError.dependency).toBe(specifier);
        expect(loadError.cause).toBeInstanceOf(Error);
      } finally {
        vi.doUnmock(specifier);
      }
    }
  });
});

describe('adaptConnectModule — handleUniversal (M139b §3.11)', () => {
  it('hands the universal request to the handler as-is and returns its response', async () => {
    const { modules } = createFakeModules();
    const seen: unknown[] = [];
    const handler = Object.assign(
      (universal: unknown) => {
        seen.push(universal);
        return Promise.resolve({ status: 201 });
      },
      { requestPath: '/p.S/M' },
    );
    const request = {
      httpVersion: '',
      method: 'POST',
      url: 'http://x/p.S/M',
      header: new Headers(),
      body: (async function* () {})(),
    };
    const reply = await adaptConnectModule(modules).handleUniversal(handler, request);
    expect(reply.status).toBe(201);
    expect(seen).toEqual([request]);
    expect(seen[0]).toBe(request);
  });
});

/** Stands in for `@connectrpc/connect`'s `ConnectError`. */
class FakeConnectError extends Error {
  readonly code: number;
  /** Connect's own arity: `(message, code, metadata?, details?, cause?)`. */
  constructor(message: string, code: number, ...rest: [unknown?, unknown?, unknown?]) {
    super(message, { cause: rest[2] });
    this.code = code;
  }
}

describe('adaptConnectModule — the client side (M139b §3.12)', () => {
  it('builds clients with createClient and classifies Unavailable by code', () => {
    const { modules } = createFakeModules();
    const runtime = adaptConnectModule(modules);
    const transport = { unary: () => Promise.resolve(1), stream: () => Promise.resolve(2) };
    expect(runtime.createClient('svc', transport)).toEqual({ service: 'svc', transport });
    const unavailable = runtime.unavailable('down');
    expect(unavailable).toBeInstanceOf(FakeConnectError);
    expect([unavailable.message, (unavailable as FakeConnectError).code]).toEqual(['down', 14]);
    expect(runtime.isUnavailable(unavailable)).toBe(true);
    expect(runtime.isUnavailable(new FakeConnectError('bad', 3))).toBe(false);
    expect(runtime.isUnavailable(new Error('down'))).toBe(false);
    const cause = new Error('refused');
    expect((runtime.unavailable('again', cause) as Error & { cause?: unknown }).cause).toBe(cause);
    const calm = runtime.resourceExhausted('calm', cause) as FakeConnectError & { cause?: unknown };
    expect([calm.message, calm.code, calm.cause]).toEqual(['calm', 8, cause]);
    expect(runtime.isUnavailable(calm)).toBe(false);
  });
});

describe('importConnectNode — the guarded import (M113d §3.1)', () => {
  it('keeps the specifier a literal awaited import()', () => {
    const source = readFileSync(
      new URL('../../src/client/connect-node-loader.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain("return await import('@connectrpc/connect-node');");
  });

  it('rejects with OptionalDependencyUnavailableError when the package is absent', async () => {
    // No resetModules: the import() inside importConnectNode runs at call time,
    // so the mock reaches the module instance coverage measures.
    vi.doMock('@connectrpc/connect-node', () => {
      throw new Error('Cannot find package');
    });
    try {
      const caught = (await importConnectNode().catch((e: unknown) => e)) as Error & {
        dependency: string;
      };
      expect([caught.name, caught.dependency]).toEqual([
        'OptionalDependencyUnavailableError',
        '@connectrpc/connect-node',
      ]);
    } finally {
      vi.doUnmock('@connectrpc/connect-node');
    }
  });
});
