/**
 * The missing-method warning is logged at start, before any request, for
 * services given in the options and services added later.
 */
import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import {
  CAPABILITIES,
  type GrpcServiceDefinition,
  type IGrpcService,
  type ILogger,
  type IPlugin,
} from '@setu-ts/common';
import { GrpcPlugin } from '../../src/plugin/grpc-plugin.ts';
import { loadConnectModule } from '../../src/transports/connect-loader.ts';
import { ECHO_DESCRIPTOR_BASE64 } from '../fixtures/echo-descriptors.ts';

interface Line {
  message: string;
  metadata?: Readonly<Record<string, unknown>> | undefined;
}

async function reviveEchoService(): Promise<GrpcServiceDefinition> {
  const runtime = await loadConnectModule();
  const registry = runtime.reviveDescriptorSet(ECHO_DESCRIPTOR_BASE64);
  return runtime.getService(registry, 'example.EchoService') as GrpcServiceDefinition;
}

function capturingLogger(): { logger: ILogger; warnings: Line[] } {
  const warnings: Line[] = [];
  const logger: ILogger = {
    level: 'error',
    fatal() {},
    error() {},
    warn(message, metadata) {
      warnings.push({ message, metadata });
    },
    info() {},
    debug() {},
    trace() {},
    child() {
      return logger;
    },
  };
  return { logger, warnings };
}

function loggerPlugin(logger: ILogger): IPlugin {
  return {
    name: 'capturing-logger',
    version: '1.0.0',
    provides: [CAPABILITIES.LOGGER],
    register(ctx) {
      ctx.services.register(CAPABILITIES.LOGGER, logger);
    },
  };
}

const EXPECTED_WARNING = {
  message: 'gRPC service has methods without a handler; they answer Unimplemented',
  metadata: { service: 'example.EchoService', missing: ['echo', 'ping'] },
};

describe('the missing-method warning', () => {
  it('is logged at start for a service given in the options, before any request', async () => {
    const { logger, warnings } = capturingLogger();
    const definition = await reviveEchoService();
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        loggerPlugin(logger),
        GrpcPlugin({ services: [{ definition, implementation: {} }] }),
      ],
    });
    await app.start({ port: 0 });
    try {
      expect(warnings).toEqual([EXPECTED_WARNING]);
      await app.fetch(
        new Request('http://localhost:0/example.EchoService/Echo', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ message: 'x' }),
        }),
      );
      expect(warnings).toEqual([EXPECTED_WARNING]);
    } finally {
      await app.stop();
    }
  });

  it('is logged when a service is added after start, and not again on the first request', async () => {
    const { logger, warnings } = capturingLogger();
    const app = createApplication({
      plugins: [RuntimePlugin(), loggerPlugin(logger), GrpcPlugin()],
    });
    await app.start({ port: 0 });
    try {
      const grpc = app.services.get<IGrpcService>(CAPABILITIES.GRPC);
      expect(warnings).toEqual([]);
      grpc.addService(await reviveEchoService(), {});
      expect(warnings).toEqual([EXPECTED_WARNING]);
      await app.fetch(
        new Request('http://localhost:0/example.EchoService/Echo', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ message: 'x' }),
        }),
      );
      expect(warnings).toEqual([EXPECTED_WARNING]);
    } finally {
      await app.stop();
    }
  });
});
