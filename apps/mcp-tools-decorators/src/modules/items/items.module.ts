import { Module } from '@setu-ts/decorator-plugin';
import { ItemsController } from './items.controller.ts';

/** The items feature: the decorated controller over the module-local store. */
@Module({ controllers: [ItemsController] })
export class ItemsModule {}
