import { Module } from '@setu-ts/decorator-plugin';
import { CatalogueController } from './catalogue.controller.ts';
import { CatalogueService } from './catalogue.service.ts';

/**
 * The catalogue module: a decorated controller over a decorated service,
 * bound by `DecoratorPlugin` through the modules list.
 */
@Module({ controllers: [CatalogueController], providers: [CatalogueService] })
export class CatalogueModule {}
