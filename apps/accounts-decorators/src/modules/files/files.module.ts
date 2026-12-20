import { Module } from '@setu-ts/decorator-plugin';
import { FilesController } from './files.controller.ts';

/** The files module: the decorated controller over the guarded file routes. */
@Module({ controllers: [FilesController] })
export class FilesModule {}
