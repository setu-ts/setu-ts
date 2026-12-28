import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CAPABILITIES } from '@setu-ts/common';
import type { GrpcServiceDefinition } from '@setu-ts/common';
import { GrpcPlugin } from '../../src/index.ts';
import { loadConnectModule } from '../../src/transports/connect-loader.ts';
import { ECHO_DESCRIPTOR_BASE64 } from '../fixtures/echo-descriptors.ts';
import {
  containsLoggerFailure,
  registeredLogger,
} from '../../../../test/fixtures/registered-logger.ts';

containsLoggerFailure(
  'procedure failure logging preserves the wire response',
  async (logger) => {
    const runtime = await loadConnectModule();
    const registry = runtime.reviveDescriptorSet(ECHO_DESCRIPTOR_BASE64);
    const definition = runtime.getService(registry, 'example.EchoService') as GrpcServiceDefinition;
    const app = createApplication({
      plugins: [RuntimePlugin(), registeredLogger(logger), GrpcPlugin()],
    });
    await app.start();
    try {
      app.services.get(CAPABILITIES.GRPC).addService(definition, {
        echo: () => {
          throw new Error('procedure failed');
        },
      });
      const response = await app.fetch(
        new Request('http://example.test/example.EchoService/Echo', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{"message":"one"}',
        }),
      );
      return [response.status, await response.text()];
    } finally {
      await app.stop();
    }
  },
  'gRPC handler failed',
);
