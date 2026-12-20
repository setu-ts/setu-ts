/**
 * Controller decorators — mark classes as controllers and assign a base path
 * prefix / API version.
 *
 * @module
 */
import '../metadata/symbol-metadata.ts';

import { classDecorator } from '../metadata/context-bridge.ts';
import type { SetuClassDecorator } from '../metadata/context-bridge.ts';

/**
 * Marks a class as a controller and assigns a base path prefix for all its
 * routes.
 *
 * @param path - Base path prefix (e.g. `'/users'`)
 * @returns A class decorator
 * @example
 * ```typescript
 * @Controller('/users')
 * class UserController {
 *   @Get('/')
 *   list() { … }
 * }
 * ```
 * @since 0.1.0
 */
export function Controller(path: string): SetuClassDecorator {
  return classDecorator((store, target) => {
    store.mergeController(target, { path });
  });
}

/**
 * Assigns an API version to every route of a controller.
 *
 * The version is a route property, and the application's `versioning`
 * strategy decides how it is used:
 *
 * - `'uri'` (the default): the kernel registers each route at
 *   `/<version><path>`, so `@Version('v1')` on `/users` answers `/v1/users`.
 *   Any text works, as it always has (`'api/v1'` → `/api/v1/users`).
 * - `'header'` or `'media-type'`: the path is unchanged and the version is a
 *   dimension of the route; the kernel reads it from the configured header or
 *   `Accept` parameter. The id must be one token of letters, digits, `.`, `_`
 *   and `-`.
 *
 * @param version - Version id (e.g. `'v1'`, `'2'`, `'api/v1'`)
 * @returns A class decorator
 * @example
 * ```typescript
 * @Controller('/users')
 * @Version('v1')
 * class UserController { … }
 * ```
 * @since 0.1.0
 */
export function Version(version: string): SetuClassDecorator {
  return classDecorator((store, target) => {
    store.mergeController(target, { version });
  });
}
