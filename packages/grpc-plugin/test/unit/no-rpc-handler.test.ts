/**
 * GrpcPlugin registers its service without requesting an HTTP adapter.
 * gRPC dispatch is handled by the kernel terminal handler after the middleware
 * pipeline.
 */

import { describe, expect, it } from 'vitest';
import { GrpcPlugin } from '../../src/plugin/grpc-plugin.ts';
import { CAPABILITIES } from '@setu-ts/common';
import type { HealthIndicatorFn, IGrpcService, IPluginContext } from '@setu-ts/common';
import {
  createFakeConnectRuntime,
  fakeFile,
  fakeService,
} from '../fixtures/fake-connect-runtime.ts';

const HEALTH = 'grpc.health.v1.Health';
const REFLECTION = 'grpc.reflection.v1.ServerReflection';

function createHarness() {
  const registered = new Map<string, unknown>();
  const indicators = new Map<string, HealthIndicatorFn>();
  const closeHooks: Array<() => void | Promise<void>> = [];

  const ctx = {
    services: {
      get(token: string) {
        throw new Error(`Service not registered: ${token}`);
      },
      register(token: string, service: unknown) {
        registered.set(token, service);
      },
    },
    health: {
      register(name: string, indicator: HealthIndicatorFn) {
        indicators.set(name, indicator);
      },
    },
    lifecycle: {
      onClose(hook: () => void | Promise<void>) {
        closeHooks.push(hook);
      },
      onBootstrap: () => {},
    },
    logger: {
      warn: () => {},
      info: () => {},
      error: () => {},
      debug: () => {},
    },
  } as unknown as IPluginContext;

  return { ctx, registered, indicators, closeHooks };
}

describe('GrpcPlugin registration without an HTTP adapter', () => {
  it('still registers IGrpcService under CAPABILITIES.GRPC', async () => {
    const harness = createHarness();
    const runtime = createFakeConnectRuntime({
      services: [
        fakeService(HEALTH, ['Check'], fakeFile('grpc/health/v1/health.proto')),
        fakeService(REFLECTION, ['ServerReflectionInfo'], fakeFile('grpc/reflection/v1/r.proto')),
      ],
    });

    await GrpcPlugin({ connectModule: runtime }).register?.(harness.ctx);

    const service = harness.registered.get(CAPABILITIES.GRPC) as IGrpcService;
    expect(service).toBeDefined();
    expect(service.available).toBe(true);
  });

  it('gRPC is available without an HTTP adapter', async () => {
    const harness = createHarness();
    const runtime = createFakeConnectRuntime({
      services: [
        fakeService(HEALTH, ['Check'], fakeFile('grpc/health/v1/health.proto')),
        fakeService(REFLECTION, ['ServerReflectionInfo'], fakeFile('grpc/reflection/v1/r.proto')),
      ],
    });

    await GrpcPlugin({ connectModule: runtime }).register?.(harness.ctx);

    const service = harness.registered.get(CAPABILITIES.GRPC) as IGrpcService;
    // available is true because the kernel dispatches gRPC (not the adapter)
    expect(service.available).toBe(true);
    expect(typeof service.handleRequest).toBe('function');
  });
});
