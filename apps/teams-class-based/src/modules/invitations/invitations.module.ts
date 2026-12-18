import { Module } from '@setu-ts/decorator-plugin';
import { AccessModule } from '../access/access.module.ts';
import { InvitationsController } from './invitations.controller.ts';
import { InvitationsService } from './invitations.service.ts';

/** The invitations module. */
@Module({
  imports: [AccessModule],
  controllers: [InvitationsController],
  providers: [InvitationsService],
})
export class InvitationsModule {}
