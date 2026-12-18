import { Module } from '@setu-ts/decorator-plugin';
import { AccessModule } from '../access/access.module.ts';
import { RolesController } from './roles.controller.ts';
import { RolesService } from './roles.service.ts';

/** The roles module. */
@Module({
  imports: [AccessModule],
  controllers: [RolesController],
  providers: [RolesService],
})
export class RolesModule {}
