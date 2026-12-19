import { Module } from '@setu-ts/decorator-plugin';
import { MembersController } from './members.controller.ts';
import { MembersService } from './members.service.ts';

/** The members module. */
@Module({
  controllers: [MembersController],
  providers: [MembersService],
})
export class MembersModule {}
