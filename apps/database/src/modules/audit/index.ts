import type { IRouterApi, IServiceRegistry } from '@setu-ts/common';
import { registerAuditRoutes } from './audit.controller.ts';

/** Registers the audit feature routes. */
export function registerAuditModule(router: IRouterApi, services?: IServiceRegistry): void {
  if (services === undefined) {
    throw new Error('The audit module needs the application service registry.');
  }
  registerAuditRoutes(router, services);
}
