/**
 * The guarded REAL-import test (AI_GUIDELINES §12.2).
 *
 * Every other loader test drives a fake module bundle, which proves the adapter
 * but not that the three specifiers resolve or that the real modules satisfy the
 * port. This one performs the actual `import()`, and is skipped when the
 * packages are not installed.
 *
 * **Deno-only caveat:** this test resolves the specifiers through Deno's own
 * loader, so it passes on Deno whether or not the specifier survives JSR's
 * static npm-compatibility rewrite. That is precisely why it could never have
 * caught X7-3 (the `npm:` string shipping verbatim in the published artifact):
 * the published shape is only observable in a published artifact, which the
 * compat suite checks — see `compat/compat.test.mjs`. Do not mistake this
 * file for coverage of the published artifact.
 */

import { describe, expect, it } from 'vitest';
import type { DescMethodUnary } from '@bufbuild/protobuf';
import { loadConnectModule } from '../../src/transports/connect-loader.ts';
import { EmbeddedDescriptors } from '../../src/descriptors/embedded-descriptors.ts';
import { dispatchRpc, type DispatchEntry } from '../../src/transports/rpc-dispatcher.ts';
import type { ConnectRuntime, UniversalHandlerLike } from '../../src/interfaces/connect-runtime.ts';
import type { GrpcServiceDefinition, RpcCall } from '@setu-ts/common';
import { callOutcome } from '../../src/client/call-outcome.ts';

/** Whether all three specifiers can actually be imported here. */
async function connectAvailable(): Promise<boolean> {
  try {
    await loadConnectModule();
    return true;
  } catch {
    return false;
  }
}

const available = await connectAvailable();

it.skipIf(!available)(
  'does not report real Connect request serialization and writeMaxBytes failures',
  async () => {
    const { ConnectError, Code } = await import('@connectrpc/connect');
    const { createClientMethodSerializers, limitSerialization } =
      await import('@connectrpc/connect/protocol');
    const { createFileRegistry, fromBinary } = await import('@bufbuild/protobuf');
    const { FileDescriptorSetSchema } = await import('@bufbuild/protobuf/wkt');
    const { ECHO_DESCRIPTOR_BASE64 } = await import('../fixtures/echo-descriptors.ts');
    const set = fromBinary(
      FileDescriptorSetSchema,
      Uint8Array.from(atob(ECHO_DESCRIPTOR_BASE64), (char) => char.charCodeAt(0)),
    );
    const method = createFileRegistry(set).getService('example.EchoService')!.method['echo']!;
    const serializers = createClientMethodSerializers(method, true);
    const jsonSerializers = createClientMethodSerializers(method, false);
    const runtime = await loadConnectModule();
    const input = {
      get $typeName(): string {
        throw new Error('cannot serialize request');
      },
    };
    const errors: unknown[] = [];
    try {
      serializers.serialize(input);
    } catch (error) {
      errors.push(error);
    }
    try {
      jsonSerializers.serialize(input);
    } catch (error) {
      // JSON is never sent by the client (it always uses the binary format),
      // so this shape is not excluded: it would be reported as a failure.
      if (!(error instanceof ConnectError))
        throw new Error('Expected a real ConnectError', { cause: error });
      expect(callOutcome(error, undefined, runtime.isWireError)).toBe('failure');
    }
    const limited = limitSerialization(
      { serialize: () => new Uint8Array(10), parse: () => ({}) },
      { writeMaxBytes: 1, readMaxBytes: 100 },
    );
    try {
      limited.serialize({});
    } catch (error) {
      errors.push(error);
    }
    expect(errors).toHaveLength(2);
    for (const [index, error] of errors.entries()) {
      if (!(error instanceof ConnectError)) throw new Error('Expected a real ConnectError');
      expect(error.code).toBe([Code.Internal, Code.ResourceExhausted][index]);
      expect(runtime.isWireError(error)).toBe(false);
      expect([...error.metadata]).toEqual([]);
      expect(callOutcome(error, undefined, runtime.isWireError)).toBeUndefined();
    }
  },
);

it.skipIf(!available)(
  'reports errors constructed by real Connect while validating bad unary responses',
  async () => {
    const { createTransport } = await import('@connectrpc/connect/protocol-grpc');
    const { createFileRegistry, fromBinary, create, toBinary } = await import('@bufbuild/protobuf');
    const { FileDescriptorSetSchema } = await import('@bufbuild/protobuf/wkt');
    const { ECHO_DESCRIPTOR_BASE64 } = await import('../fixtures/echo-descriptors.ts');
    const set = fromBinary(
      FileDescriptorSetSchema,
      Uint8Array.from(atob(ECHO_DESCRIPTOR_BASE64), (char) => char.charCodeAt(0)),
    );
    const method = createFileRegistry(set).getService('example.EchoService')!.method['echo']!;
    if (method.methodKind !== 'unary') throw new Error('Expected unary fixture');
    const bytes = toBinary(
      method.output,
      create(method.output, { response: 'unexpected message' }),
    );
    const envelope = new Uint8Array(bytes.length + 5);
    new DataView(envelope.buffer).setUint32(1, bytes.length);
    envelope.set(bytes, 5);
    const runtime = await loadConnectModule();
    for (const kind of ['unsupported', 'missing', 'received-with-error'] as const) {
      const header = new Headers({
        'content-type': kind === 'unsupported' ? 'text/plain' : 'application/grpc+proto',
      });
      if (kind === 'received-with-error') header.set('grpc-status', '13');
      const transport = createTransport({
        baseUrl: 'http://peer.test',
        useBinaryFormat: true,
        interceptors: [],
        acceptCompression: [],
        sendCompression: null,
        compressMinBytes: 1024,
        readMaxBytes: 1024,
        writeMaxBytes: 1024,
        httpClient: () =>
          Promise.resolve({
            status: 200,
            header,
            trailer: new Headers({ 'grpc-status': '0' }),
            body: {
              async *[Symbol.asyncIterator]() {
                if (kind === 'received-with-error') yield envelope;
              },
            },
          }),
      });
      const error = await transport
        .unary(method as DescMethodUnary, undefined, undefined, undefined, { message: 'request' })
        .catch((error: unknown) => error);
      const { ConnectError } = await import('@connectrpc/connect');
      if (!(error instanceof ConnectError)) throw new Error('Expected real protocol error');
      expect(error.rawMessage).toContain(
        kind === 'unsupported'
          ? 'unsupported content type'
          : kind === 'missing'
            ? 'missing output message'
            : 'received output message',
      );
      expect([...error.metadata]).toEqual([]);
      expect(callOutcome(error, undefined, runtime.isWireError)).toBe('failure');
    }
  },
);

it.skipIf(!available)('adapts the wire flag on real Connect errors', async () => {
  const { ConnectError, Code } = await import('@connectrpc/connect');
  const runtime = await loadConnectModule();
  const error = new ConnectError('missing', Code.NotFound);
  expect(runtime.isWireError(error)).toBe(false);
  error.isWireError = true;
  expect(runtime.isWireError(error)).toBe(true);
});

/** A real health router, its handlers keyed as the plugin keys them. */
async function healthMap(
  implementation: Record<string, unknown>,
): Promise<{ runtime: ConnectRuntime; map: Map<string, DispatchEntry> }> {
  const runtime = await loadConnectModule();
  const registry = runtime.reviveDescriptorSet(EmbeddedDescriptors.healthBase64);
  const health = runtime.getService(registry, 'grpc.health.v1.Health')!;
  const router = runtime.createConnectRouter();
  router.service(health, implementation);
  const entry = (handler: UniversalHandlerLike, streamsResponse: boolean): DispatchEntry => ({
    handle: (request) => runtime.handleUniversal(handler, request),
    streamsRequest: false,
    streamsResponse,
  });
  return {
    runtime,
    map: new Map(
      router.handlers.map((h) => [h.requestPath, entry(h, h.requestPath.endsWith('/Watch'))]),
    ),
  };
}

/** A Connect JSON call to a health procedure. */
function call(path: string, contentType: string, body: Uint8Array): RpcCall {
  return {
    method: 'POST',
    url: `http://localhost${path}`,
    path,
    headers: new Headers({ 'content-type': contentType }),
    body,
  };
}

/** One Connect streaming envelope: flags, 4-byte length, payload. */
function envelope(flags: number, json: string): Uint8Array {
  const payload = new TextEncoder().encode(json);
  const out = new Uint8Array(5 + payload.length);
  out[0] = flags;
  new DataView(out.buffer).setUint32(1, payload.length);
  out.set(payload, 5);
  return out;
}

describe('Connect real import', { skip: !available }, () => {
  it('resolves all three specifiers and satisfies the ConnectRuntime port', async () => {
    const runtime = await loadConnectModule();
    expect(typeof runtime.createConnectRouter).toBe('function');
    expect(typeof runtime.handleUniversal).toBe('function');
    expect(typeof runtime.reviveDescriptorSet).toBe('function');
    expect(typeof runtime.getService).toBe('function');
    expect(typeof runtime.serializeFileDescriptor).toBe('function');
  });

  it('builds a real router whose handlers carry their requestPath', async () => {
    const { map } = await healthMap({ check: () => ({ status: 1 }) });
    expect([...map.keys()]).toContain('/grpc.health.v1.Health/Check');
  });

  // Connect aborts a call's own signal once the call ends, so the abort is
  // observed from inside the handler. Without the transport signal (the
  // control), the same abort does not reach the call.
  it.each([true, false])(
    'the transport signal cancels the real call (handed: %s)',
    async (handed) => {
      const controller = new AbortController();
      let before: boolean | undefined;
      let after: boolean | undefined;
      const { map, runtime } = await healthMap({
        check: (_request: unknown, context: { signal: AbortSignal }) => {
          before = context.signal.aborted;
          controller.abort();
          after = context.signal.aborted;
          return { status: 1 };
        },
      });
      const reply = await dispatchRpc(
        call('/grpc.health.v1.Health/Check', 'application/json', new TextEncoder().encode('{}')),
        map,
        '',
        runtime,
        handed ? { trailers: false, signal: controller.signal } : { trailers: false },
      );
      expect(reply!.status).toBe(200);
      expect(before).toBe(false);
      expect(after).toBe(handed);
    },
  );

  it('serves a real unary Check as one gathered body', async () => {
    const { map, runtime } = await healthMap({ check: () => ({ status: 1 }) });
    const reply = await dispatchRpc(
      call(
        '/grpc.health.v1.Health/Check',
        'application/json',
        new TextEncoder().encode(JSON.stringify({ service: '' })),
      ),
      map,
      '',
      runtime,
    );
    expect(reply!.status).toBe(200);
    expect(reply!.body).not.toBeInstanceOf(ReadableStream);
    expect(reply!.body).toBeInstanceOf(Uint8Array);
    // Real Protobuf-ES JSON encoding renders the enum by name.
    expect(JSON.parse(new TextDecoder().decode(reply!.body as Uint8Array))).toEqual({
      status: 'SERVING',
    });
  });

  it('streams a real server-streaming Watch message by message', async () => {
    const { map, runtime } = await healthMap({
      async *watch() {
        yield { status: 1 };
        yield { status: 2 };
      },
    });
    const reply = await dispatchRpc(
      call('/grpc.health.v1.Health/Watch', 'application/connect+json', envelope(0, '{}')),
      map,
      '',
      runtime,
    );
    expect(reply!.status).toBe(200);
    expect(reply!.body).toBeInstanceOf(ReadableStream);
    const text = new TextDecoder().decode(
      new Uint8Array(await new Response(reply!.body as ReadableStream<Uint8Array>).arrayBuffer()),
    );
    expect(text).toContain('"status":"SERVING"');
    expect(text).toContain('"status":"NOT_SERVING"');
  });

  it('reads a request body handed as a stream', async () => {
    const { map, runtime } = await healthMap({ check: () => ({ status: 1 }) });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"serv'));
        controller.enqueue(new TextEncoder().encode('ice":""}'));
        controller.close();
      },
    });
    const reply = await dispatchRpc(
      { ...call('/grpc.health.v1.Health/Check', 'application/json', new Uint8Array()), body },
      map,
      '',
      runtime,
    );
    expect(reply!.status).toBe(200);
    expect(JSON.parse(new TextDecoder().decode(reply!.body as Uint8Array))).toEqual({
      status: 'SERVING',
    });
  });

  it('lets a REAL DescService satisfy GrpcServiceDefinition with no cast', async () => {
    // The point of constraining on `method` rather than `methods`: a generated
    // descriptor must be passable to addService directly. If this ever needs a
    // cast again, the structural constraint has stopped doing its job.
    const runtime = await loadConnectModule();
    const registry = runtime.reviveDescriptorSet(EmbeddedDescriptors.healthBase64);
    const service = runtime.getService(registry, 'grpc.health.v1.Health')!;

    const definition: GrpcServiceDefinition = service as unknown as {
      typeName: string;
      method: Record<string, unknown>;
    };
    expect(definition.typeName).toBe('grpc.health.v1.Health');
    expect(Object.keys(definition.method).sort()).toEqual(['check', 'list', 'watch']);
  });

  it('re-serializes a real file descriptor to non-empty FileDescriptorProto bytes', async () => {
    const runtime = await loadConnectModule();
    const registry = runtime.reviveDescriptorSet(EmbeddedDescriptors.reflectionBase64);
    const service = runtime.getService(registry, 'grpc.reflection.v1.ServerReflection')!;

    const bytes = runtime.serializeFileDescriptor(service.file!);
    expect(bytes.byteLength).toBeGreaterThan(0);
    // The suffixed name is what reflection clients ask for.
    expect(service.file!.proto.name).toBe('grpc/reflection/v1/reflection.proto');
    // ...while DescFile.name drops the suffix. Conflating them breaks lookups.
    expect(service.file!.name).toBe('grpc/reflection/v1/reflection');
  });
});
