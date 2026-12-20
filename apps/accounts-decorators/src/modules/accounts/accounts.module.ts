import { Module } from '@setu-ts/decorator-plugin';
import {
  AccountsController,
  AccountPagesController,
  TokenController,
} from './accounts.controller.ts';

/**
 * The accounts module: the `/accounts` routes, the `/token` pair, and the
 * two pages the mailed links open, all declared by decorated controllers.
 */
@Module({ controllers: [AccountsController, TokenController, AccountPagesController] })
export class AccountsModule {}
