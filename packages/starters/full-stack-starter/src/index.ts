/**
 * @module
 *
 * Full-stack starter bundle — every capability plugin with sensible defaults.
 *
 * Provides a single factory {@linkcode createFullStackApp} that returns a fully wired
 * {@linkcode IKernelApplication} with the curated full-stack plugin set and error-handling
 * middleware. Also exposes the option type {@linkcode FullStackStarterOptions} and the
 * plugin builder {@linkcode buildFullStackPlugins} for advanced composition.
 *
 * @see {@link https://www.npmjs.com/package/@setu-ts/full-stack-starter}
 */

export { createFullStackApp } from './app.ts';
export type { FullStackStarterOptions } from './options.ts';
export { buildFullStackPlugins } from './app.ts';
// Config-driven composition: options derived from configuration that is only
// known at runtime, resolved before the plugins are constructed.
export {
  createFullStackAppFromConfig,
  fullStackConfigOf,
  FullStackConfigUnavailableError,
} from './from-config.ts';
export type { FromConfigOptions } from './from-config.ts';
// Re-exported because `FullStackStarterOptions` inherits the `realtime` arm
// through the microservice and REST tiers, so naming its type must not require
// reaching past this package. Routed through the microservice tier, which is the
// only starter this package pins — the same chain the option types follow.
// The request-bound localizer token (M143l §3.12): a loader reads the
// request's localizer with `getService(context, REQUEST_LOCALIZER)`, and
// kernel code with `resolveRequestService(ctx, REQUEST_LOCALIZER)`. Only the
// token is exported — the plugin that registers it is internal to the
// starter's composition.
export { REQUEST_LOCALIZER } from './request-localizer-plugin.ts';
export type { RealtimeArm } from '@setu-ts/microservice-starter';
export type { StarterComposition } from '@setu-ts/microservice-starter';
// Re-exported for the same reason: the gated `static` arm carries this shape,
// so naming it must not require installing `@setu-ts/static-plugin` separately.
export type { StaticPluginOptions } from '@setu-ts/static-plugin';
