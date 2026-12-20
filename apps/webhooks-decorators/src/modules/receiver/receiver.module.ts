import { Module } from '@setu-ts/decorator-plugin';
import { ReceiverController } from './receiver.controller.ts';

/**
 * The receiver module: the bare `POST /receiver` controller, bound by
 * `DecoratorPlugin` through the modules list.
 */
@Module({ controllers: [ReceiverController] })
export class ReceiverModule {}
