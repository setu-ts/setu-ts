import { Module } from '@setu-ts/decorator-plugin';

/**
 * The echo feature's module declaration.
 *
 * It lists no controllers or providers: the feature's only entry point is the
 * `@GrpcService` class `EchoService`, an ingress class, and `@Module` has no
 * ingress list, so `setu.config.ts` passes it to `DecoratorPlugin({ ingress })`.
 */
@Module({})
export class EchoModule {}
