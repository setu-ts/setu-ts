import { Module } from '@setu-ts/decorator-plugin';
import { OrdersController } from './orders.controller.ts';

/**
 * The orders module: the order creation and update controllers, bound by
 * `DecoratorPlugin` through the modules list.
 */
@Module({ controllers: [OrdersController] })
export class OrdersModule {}
