import { Module } from '@setu-ts/decorator-plugin';
import { EscalationService } from './escalation.ts';
import { GrantsService } from './grants.ts';
import { OwnerFenceService } from './workspace.ts';

/**
 * Provides the access rules every membership-writing module shares: the
 * escalation check, the grant row helpers and the owner fence.
 */
@Module({ providers: [EscalationService, GrantsService, OwnerFenceService] })
export class AccessModule {}
