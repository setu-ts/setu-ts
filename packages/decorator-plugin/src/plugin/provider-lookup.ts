/**
 * The registry-then-container provider lookup shared by the decorator
 * plugin's start-time capability checks and its capability-token middleware
 * resolution.
 *
 * Not exported from the package barrel — these are implementation details.
 *
 * @module
 */
import type { IPluginContext } from '@setu-ts/common';

/** The four outcomes of a provider lookup, discriminated by `state`. */
export type ProviderLookup =
  | { readonly state: 'absent' }
  | { readonly state: 'scoped'; readonly cause: Error }
  | { readonly state: 'unresolved'; readonly cause: Error }
  | { readonly state: 'resolved'; readonly provider: unknown };

/** Looks in the registry, then resolves through the root DI container. */
export function providerFor(ctx: IPluginContext, token: string): ProviderLookup {
  if (ctx.services.has(token)) {
    return { state: 'resolved', provider: ctx.services.get<object>(token) };
  }
  const container = ctx.container;
  if (container?.has(token) === true) {
    try {
      return { state: 'resolved', provider: container.resolve<unknown>(token) };
    } catch (error) {
      if (error instanceof Error) {
        if (error.name === 'ScopeRequiredError') return { state: 'scoped', cause: error };
        if (error.name === 'ContainerValidationError') return { state: 'unresolved', cause: error };
      }
      throw error;
    }
  }
  return { state: 'absent' };
}
