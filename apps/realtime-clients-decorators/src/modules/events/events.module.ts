import { Module } from '@setu-ts/decorator-plugin';
import { EventsController } from './events.controller.ts';
import { EventsService } from './events.service.ts';

/**
 * The events module: the SSE stream controller over its stream-keeping
 * service, bound by `DecoratorPlugin` through the modules list.
 */
@Module({ controllers: [EventsController], providers: [EventsService] })
export class EventsModule {}
