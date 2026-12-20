import { Module } from '@setu-ts/decorator-plugin';
import { ImportsController } from './imports.controller.ts';

/** The import feature: the decorated upload and job-status routes. */
@Module({ controllers: [ImportsController] })
export class ImportsModule {}
