import { OptionalDependencyUnavailableError } from '@setu-ts/common';
import type { TestContext } from 'vitest';

/** Loads a probe dependency, skipping only when the requested package is missing. */
export async function loadOptionalProbePackage<T>(
  ctx: TestContext,
  specifier: string,
  load: () => T | Promise<T>,
): Promise<T> {
  try {
    return await load();
  } catch (error) {
    const cause =
      error instanceof OptionalDependencyUnavailableError && error.dependency === specifier
        ? error.cause
        : error;
    if (
      cause instanceof Error &&
      'code' in cause &&
      (cause.code === 'ERR_MODULE_NOT_FOUND' || cause.code === 'MODULE_NOT_FOUND')
    ) {
      const missing = /^Cannot find (?:package|module) ['"]([^'"]+)['"]/.exec(cause.message)?.[1];
      const packageName = specifier
        .split('/')
        .slice(0, specifier.startsWith('@') ? 2 : 1)
        .join('/');
      if (missing === specifier || missing === packageName) ctx.skip();
    }
    throw error;
  }
}
