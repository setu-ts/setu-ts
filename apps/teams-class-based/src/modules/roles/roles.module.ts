import { Module } from '@setu-ts/decorator-plugin';
import { RolesController } from './roles.controller.ts';
import { RolesService } from './roles.service.ts';

/** The roles module. */
@Module({
  controllers: [RolesController],
  providers: [RolesService],
})
export class RolesModule {}
