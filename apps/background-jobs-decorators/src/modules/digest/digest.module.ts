import { Module } from '@setu-ts/decorator-plugin';
import { DigestController } from './digest.controller.ts';

/** The digest feature: the decorated route that reads the worker's record. */
@Module({ controllers: [DigestController] })
export class DigestModule {}
