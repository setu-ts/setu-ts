import { Module } from '@setu-ts/decorator-plugin';
import { ProjectsController } from './projects.controller.ts';
import { ProjectsService } from './projects.service.ts';

/** The projects module. */
@Module({ controllers: [ProjectsController], providers: [ProjectsService] })
export class ProjectsModule {}
