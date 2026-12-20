import { Module } from '@setu-ts/decorator-plugin';
import { AuditController } from './audit.controller.ts';

/** The audit module: the decorated controller serving `GET /audit/verify`. */
@Module({ controllers: [AuditController] })
export class AuditModule {}
