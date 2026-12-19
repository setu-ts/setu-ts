import { Module } from '@setu-ts/decorator-plugin';
import { InboxController } from './inbox.controller.ts';

/** The inbox feature: the decorated routes over the notification read side. */
@Module({ controllers: [InboxController] })
export class InboxModule {}
