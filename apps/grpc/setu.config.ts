import { DecoratorPlugin } from '@setu-ts/decorator-plugin';
import { GrpcPlugin } from '@setu-ts/grpc-plugin';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { connectModule, EchoService } from './src/modules/echo/echo.service.ts';

import { MODULES, registerModules } from './src/modules/index.ts';

/** Builds an application serving gRPC-family RPC and ordinary HTTP on one port, without starting it. */
export function createApp(): IKernelApplication {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      GrpcPlugin({ connectModule }),
      // The decorated echo service: bound here, served through CAPABILITIES.GRPC.
      DecoratorPlugin({ modules: [...MODULES], ingress: [EchoService] }),
    ],
  });

  // An ordinary HTTP route beside the RPC procedures.
  app.router.get('/health', (ctx) => ctx.response.json({ status: 'ok' }));

  registerModules(app.router, app.services);
  return app;
}
