import * as protobuf from '@bufbuild/protobuf';
import * as wkt from '@bufbuild/protobuf/wkt';
import * as connect from '@connectrpc/connect';
import { GrpcMethod, GrpcService } from '@setu-ts/decorator-plugin';
import { adaptConnectModule } from '@setu-ts/grpc-plugin';
import type { GrpcServiceDefinition } from '@setu-ts/grpc-plugin';
import { ECHO_DESCRIPTOR_BASE64 } from './echo.descriptor.ts';

/** The Connect runtime the plugin serves through, assembled from the installed packages. */
export const connectModule = adaptConnectModule({ connect, protobuf, wkt });

const descriptors = connectModule.reviveDescriptorSet(ECHO_DESCRIPTOR_BASE64);
const echoService = connectModule.getService(descriptors, 'example.EchoService');
if (echoService === undefined) {
  throw new Error('The embedded descriptor set declares no example.EchoService.');
}

/** The `example.EchoService` descriptor, shared by the server and the client. */
export const ECHO_SERVICE: GrpcServiceDefinition = echoService as GrpcServiceDefinition;

/**
 * The server-side implementation of `example.EchoService`, declared with the
 * ingress (RPC) decorators instead of the functional `services` entry.
 * `DecoratorPlugin`
 * binds one instance in its `ingress` list and hands it to `GrpcPlugin` as the
 * same `addService(definition, implementation)` call the functional form makes.
 */
@GrpcService(ECHO_SERVICE)
export class EchoService {
  @GrpcMethod()
  echo(request: { message: string }): { response: string } {
    return { response: `echo: ${request.message}` };
  }

  @GrpcMethod()
  ping(): { pong: boolean } {
    return { pong: true };
  }
}
