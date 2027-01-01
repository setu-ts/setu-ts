/**
 * Connect runtime loader — the inject-or-lazy seam over the three Connect-ES /
 * Protobuf-ES specifiers (AI_GUIDELINES §12.2).
 *
 * The split is deliberate: {@linkcode adaptConnectModule} is a PURE adapter over
 * already-imported modules, so every branch is unit-testable with a hand-built
 * fake, while {@linkcode loadConnectModule} owns the three real `import()` calls
 * behind a guarded real-import test. There is no global hook and no no-op
 * fallback runtime — a missing dependency throws {@linkcode GrpcRuntimeLoadError}
 * naming the specifier, rather than degrading into a router that silently
 * answers `404`.
 *
 * Each default importer keeps its bare package specifier as a **literal** at
 * the `import()` call. A bundler, a type checker and the repository's import
 * audit see only a literal argument; a specifier routed through a parameter, a
 * map lookup, or a `(spec) => import(spec)` indirection hides the dependency
 * from all three (X7-3, which lost it from the published artifact).
 *
 * @module
 */

import { OptionalDependencyUnavailableError } from '@setu-ts/common';
import { GrpcDescriptorError, GrpcRuntimeLoadError } from '../errors/grpc-errors.ts';
import type {
  ClientTransportLike,
  ConnectRouterLike,
  ConnectRuntime,
  FileDescriptorLike,
  FileRegistryLike,
  ServiceDescriptorLike,
  UniversalHandlerLike,
  UniversalServerRequestLike,
  UniversalServerResponseLike,
} from '../interfaces/connect-runtime.ts';

/** The three specifiers the runtime is assembled from, in load order. */
const SPECIFIERS = {
  connect: '@connectrpc/connect',
  protobuf: '@bufbuild/protobuf',
  wkt: '@bufbuild/protobuf/wkt',
} as const;

/**
 * The install guidance suggested for each failing specifier. Every line names
 * all three package managers — the plugin has no runtime context here to select
 * one, and a Bun project told to run `deno add` is the defect this text
 * replaces.
 */
const INSTALL_COMMANDS: Record<keyof typeof SPECIFIERS, string> = {
  connect:
    'deno add npm:@connectrpc/connect@^2.2.0 · npm i @connectrpc/connect · bun add @connectrpc/connect',
  protobuf:
    'deno add npm:@bufbuild/protobuf@^2.7.0 · npm i @bufbuild/protobuf · bun add @bufbuild/protobuf',
  wkt: 'deno add npm:@bufbuild/protobuf@^2.7.0 · npm i @bufbuild/protobuf · bun add @bufbuild/protobuf',
};

/** Structural shape of `@connectrpc/connect`. */
export interface ConnectCoreModuleLike {
  createConnectRouter(options?: Record<string, unknown>): ConnectRouterLike;
  /** `createClient(service, transport)` (§3.12). */
  createClient(service: unknown, transport: ClientTransportLike): unknown;
  /** The `ConnectError` class. */
  ConnectError: new (
    message: string,
    code: number,
    metadata?: undefined,
    outgoingDetails?: undefined,
    cause?: unknown,
  ) => Error & {
    readonly code: number;
    readonly isWireError?: boolean;
    readonly metadata?: Headers;
  };
  /** The `Code` enum; only `Unavailable` and `ResourceExhausted` are read. */
  Code: { readonly Unavailable: number; readonly ResourceExhausted: number };
}

/** Structural shape of `@bufbuild/protobuf`. */
export interface ProtobufModuleLike {
  createFileRegistry(fileDescriptorSet: unknown): FileRegistryLike;
  fromBinary(schema: unknown, bytes: Uint8Array): unknown;
  toBinary(schema: unknown, message: unknown): Uint8Array;
}

/** Structural shape of `@bufbuild/protobuf/wkt`. */
export interface ProtobufWktModuleLike {
  FileDescriptorSetSchema: unknown;
  FileDescriptorProtoSchema: unknown;
}

/** The three modules the runtime is adapted from. */
export interface ConnectModuleLike {
  connect: ConnectCoreModuleLike;
  protobuf: ProtobufModuleLike;
  wkt: ProtobufWktModuleLike;
}

/** Decodes a base64 string into bytes. */
function decodeBase64(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Adapts already-imported Connect and Protobuf-ES modules into the internal
 * {@linkcode ConnectRuntime} port. Pure — it performs no I/O, so unit tests
 * drive it with a fake module bundle.
 *
 * @param modules - The three modules of {@linkcode ConnectModuleLike}.
 * @returns The internal runtime port every other module consumes.
 */
export function adaptConnectModule(modules: ConnectModuleLike): ConnectRuntime {
  const { connect, protobuf, wkt } = modules;

  return {
    createConnectRouter(options?: Record<string, unknown>): ConnectRouterLike {
      // The facade's `options` parameter is forwarded, not dropped (M70f §3.7):
      // without this, the `GrpcPluginOptions.interceptors` option would be dead
      // surface that never reaches Connect.
      return connect.createConnectRouter(options);
    },

    handleUniversal(
      handler: UniversalHandlerLike,
      request: UniversalServerRequestLike,
    ): Promise<UniversalServerResponseLike> {
      // A Connect `UniversalHandler` is a function carrying the descriptor
      // fields this port reads; the structural type omits the call signature
      // so hand-built test handlers need not be callable.
      const call = handler as unknown as (
        universal: UniversalServerRequestLike,
      ) => Promise<UniversalServerResponseLike>;
      return call(request);
    },

    reviveDescriptorSet(base64: string): FileRegistryLike {
      let fileDescriptorSet: unknown;
      try {
        fileDescriptorSet = protobuf.fromBinary(wkt.FileDescriptorSetSchema, decodeBase64(base64));
      } catch (cause) {
        throw new GrpcDescriptorError(
          'the embedded descriptor set could not be decoded as a FileDescriptorSet',
          { cause },
        );
      }
      return protobuf.createFileRegistry(fileDescriptorSet);
    },

    getService(registry: FileRegistryLike, serviceName: string): ServiceDescriptorLike | undefined {
      return registry.getService(serviceName);
    },

    serializeFileDescriptor(file: FileDescriptorLike): Uint8Array {
      return protobuf.toBinary(wkt.FileDescriptorProtoSchema, file.proto);
    },
    createClient(service: unknown, transport: ClientTransportLike): unknown {
      return connect.createClient(service, transport);
    },
    unavailable(message: string, cause?: unknown): Error {
      return new connect.ConnectError(
        message,
        connect.Code.Unavailable,
        undefined,
        undefined,
        cause,
      );
    },
    resourceExhausted(message: string, cause?: unknown): Error {
      return new connect.ConnectError(
        message,
        connect.Code.ResourceExhausted,
        undefined,
        undefined,
        cause,
      );
    },
    failure(code: number, message: string, cause?: unknown): Error {
      return new connect.ConnectError(message, code, undefined, undefined, cause);
    },
    isWireError(error: unknown): boolean {
      return error instanceof connect.ConnectError && error.isWireError === true;
    },
    isUnavailable(error: unknown): boolean {
      return error instanceof connect.ConnectError && error.code === connect.Code.Unavailable;
    },
    errorCode(error: unknown): number | undefined {
      return error instanceof connect.ConnectError ? error.code : undefined;
    },
    errorMetadata(error: unknown): Headers | undefined {
      return error instanceof connect.ConnectError ? error.metadata : undefined;
    },
  };
}

/**
 * A zero-argument dynamic import for one of the three runtime modules. The
 * zero-argument shape is deliberate: a specifier reaching `import()` through a
 * parameter is invisible to static analysis, so the literal must sit at the
 * `import()` call itself.
 */
export type ConnectImporter = () => Promise<unknown>;

/** The three importers the runtime is assembled from, keyed like {@linkcode SPECIFIERS}. */
export interface ConnectImporters {
  connect: ConnectImporter;
  protobuf: ConnectImporter;
  wkt: ConnectImporter;
}

/**
 * The default importers. Each keeps its bare specifier as a literal at the
 * `import()` call, the form static analysis can see. Exported (module-only, not
 * barrel) so the loader test can assert each default's source is a literal
 * `import('…')` — the property the old stringified-`import(specifier)`
 * assertion pinned and the published artifact lost.
 */
export const DEFAULT_IMPORTERS: ConnectImporters = {
  connect: async () => {
    try {
      return await import('@connectrpc/connect');
    } catch (error) {
      throw new OptionalDependencyUnavailableError('@connectrpc/connect', {
        requiredBy: '@setu-ts/grpc-plugin',
        cause: error,
      });
    }
  },
  protobuf: async () => {
    try {
      return await import('@bufbuild/protobuf');
    } catch (error) {
      throw new OptionalDependencyUnavailableError('@bufbuild/protobuf', {
        requiredBy: '@setu-ts/grpc-plugin',
        cause: error,
      });
    }
  },
  wkt: async () => {
    try {
      return await import('@bufbuild/protobuf/wkt');
    } catch (error) {
      throw new OptionalDependencyUnavailableError('@bufbuild/protobuf/wkt', {
        requiredBy: '@setu-ts/grpc-plugin',
        cause: error,
      });
    }
  },
};

/**
 * Lazily imports the three Connect/Protobuf-ES specifiers and adapts them into
 * the internal runtime port.
 *
 * @param importers - Per-key importer overrides; each key not supplied takes
 *   the real literal `import()`. Injectable so the per-specifier failure
 *   branches are unit-testable without uninstalling a package.
 * @throws {GrpcRuntimeLoadError} If any specifier cannot be imported. The error
 *   names the failing specifier and the commands that install it.
 */
export async function loadConnectModule(
  importers: Partial<ConnectImporters> = {},
): Promise<ConnectRuntime> {
  const loaded = {} as Record<keyof typeof SPECIFIERS, unknown>;

  for (const key of Object.keys(SPECIFIERS) as Array<keyof typeof SPECIFIERS>) {
    const importer = importers[key] ?? DEFAULT_IMPORTERS[key];
    try {
      loaded[key] = await importer();
    } catch (cause) {
      throw new GrpcRuntimeLoadError(SPECIFIERS[key], INSTALL_COMMANDS[key], { cause });
    }
  }

  return adaptConnectModule({
    connect: loaded.connect as ConnectCoreModuleLike,
    protobuf: loaded.protobuf as ProtobufModuleLike,
    wkt: loaded.wkt as ProtobufWktModuleLike,
  });
}
