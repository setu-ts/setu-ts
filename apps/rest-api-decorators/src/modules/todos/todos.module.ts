import { Module } from '@setu-ts/decorator-plugin';
import { TodosController } from './todos.controller.ts';
import { TodosService } from './todos.service.ts';

/** The todo feature: a decorated controller over a decorated service. */
@Module({ controllers: [TodosController], providers: [TodosService] })
export class TodosModule {}
