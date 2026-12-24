/**
 * The starter's request-bound localizer (M143l §3.12).
 *
 * Registers `localizerFor` as a request-bound service under
 * {@linkcode REQUEST_LOCALIZER}, so a loader (or any kernel code) reads the
 * request's localizer with `resolveRequestService(ctx, REQUEST_LOCALIZER)` —
 * the same seam the React Router bridge's `getService` uses. The plugin is
 * internal: it is registered by `composeFullStackPlugins` when the
 * `localization` arm is set, and only the token is exported from the barrel.
 *
 * It depends on the `localization` capability: without a
 * `LocalizationPlugin` the `localizerFor` factory would throw at request time,
 * so the dependency refuses the misconfiguration at startup instead.
 *
 * @module
 */
import type { ILocalizer, IPlugin, IPluginContext, RequestServiceToken } from '@setu-ts/common';
import { CAPABILITIES, requestService, requestServiceToken } from '@setu-ts/common';
import { localizerFor } from '@setu-ts/localization-plugin';
import { VERSION } from './version.ts';

/**
 * The starter's request-bound localizer token — `ILocalizer`, built per
 * request from the request's resolved locale.
 *
 * @since 0.14.1
 */
export const REQUEST_LOCALIZER: RequestServiceToken<ILocalizer> = requestServiceToken<ILocalizer>(
  'starter.request-localizer',
);

/**
 * Creates the internal plugin that registers {@linkcode REQUEST_LOCALIZER}.
 *
 * @returns The plugin instance
 */
export function RequestLocalizerPlugin(): IPlugin {
  return {
    name: 'full-stack-starter:request-localizer',
    version: VERSION,
    dependencies: [CAPABILITIES.LOCALIZATION],
    register(ctx: IPluginContext): void {
      ctx.services.register(REQUEST_LOCALIZER, requestService(localizerFor));
    },
  };
}
