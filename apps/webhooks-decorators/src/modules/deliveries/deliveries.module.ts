import { Module } from '@setu-ts/decorator-plugin';
import { DeliveriesController } from './deliveries.controller.ts';

/**
 * The deliveries module: the delivery-list and redelivery controllers, bound
 * by `DecoratorPlugin` through the modules list.
 */
@Module({ controllers: [DeliveriesController] })
export class DeliveriesModule {}
