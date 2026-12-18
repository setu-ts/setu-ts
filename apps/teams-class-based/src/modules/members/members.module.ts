import { Module } from '@setu-ts/decorator-plugin';
import { AccessModule } from '../access/access.module.ts';
import { MembersController } from './members.controller.ts';
import { MembersService } from './members.service.ts';

/** The members module. */
@Module({
  imports: [AccessModule],
  controllers: [MembersController],
  providers: [MembersService],
})
export class MembersModule {}
