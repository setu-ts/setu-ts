import { Module } from '@setu-ts/decorator-plugin';

/**
 * The verifications feature's module declaration. Its routes are function
 * controllers, which `registerModules` registers; its retention job is an
 * ingress class, and `@Module` has no ingress list, so `setu.config.ts` passes
 * `VerificationsRetentionJob` to `DecoratorPlugin({ ingress })`.
 */
@Module({})
export class VerificationsModule {}
