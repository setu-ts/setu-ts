import { Module } from '@setu-ts/decorator-plugin';
import { EndpointsController } from './endpoints.controller.ts';

/**
 * The endpoints module: the endpoint registration, rotation and listing
 * controllers, bound by `DecoratorPlugin` through the modules list.
 */
@Module({ controllers: [EndpointsController] })
export class EndpointsModule {}
