import { Module } from '@setu-ts/decorator-plugin';
import { AuditController } from './audit.controller.ts';
import { AuditService } from './audit.service.ts';

/** The audit module. */
@Module({ controllers: [AuditController], providers: [AuditService] })
export class AuditModule {}
