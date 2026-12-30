/**
 * ConfigProvider — immutable inline flag definitions.
 *
 * @module
 */

import type { FlagContext } from '@setu-ts/common';
import type { FlagDefinition, FlagProvider } from '../interfaces/index.ts';
import { evaluateFlag, ownFlag } from '../evaluation/flag-evaluator.ts';
import { readFlagMap } from '../evaluation/flag-rows.ts';

/**
 * Immutable config-backed flag provider.
 *
 * Flags are set at construction time and never change. Useful for simple,
 * static flag sets defined in application configuration.
 *
 * @example
 * ```typescript
 * const provider = new ConfigProvider({
 *   'beta-features': { enabled: true, users: ['user1'], percentage: 0 },
 *   'new-dashboard': { enabled: true },
 * });
 * ```
 * @since 0.1.0
 */
export class ConfigProvider implements FlagProvider {
  readonly type = 'config' as const;

  private readonly _flags: Readonly<Record<string, FlagDefinition>>;

  /**
   * @param flags - The flag map; a map that is not a plain object, or a
   *   definition that is not of its documented form, is refused here
   * @throws {TypeError} When `flags` is not a plain object or a definition is malformed
   * @throws {RangeError} When a `percentage` is not a finite number
   */
  constructor(flags: Readonly<Record<string, FlagDefinition>>) {
    // Every definition is checked before the provider can answer a request.
    this._flags = readFlagMap('options.flags', flags);
  }

  /**
   * Evaluates the flag against the immutable flag map.
   *
   * @param flag - Flag name.
   * @param context - Targeting context.
   * @returns Whether the flag is enabled.
   */
  isEnabled(flag: string, context?: FlagContext): boolean {
    return evaluateFlag(flag, ownFlag(this._flags, flag), context);
  }

  /** No-op — flags are immutable. */
  async start(): Promise<void> {
    // nothing to do
  }

  /** No-op — flags are immutable. */
  async stop(): Promise<void> {
    // nothing to do
  }
}
