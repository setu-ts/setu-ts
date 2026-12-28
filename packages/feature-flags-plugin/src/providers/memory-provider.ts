/**
 * MemoryProvider — mutable in-process flag store.
 *
 * @module
 */

import type { FlagContext } from '@setu-ts/common';
import type { FlagDefinition, FlagProvider } from '../interfaces/index.ts';
import { evaluateFlag } from '../evaluation/flag-evaluator.ts';
import { readFlagMap, readFlagRow } from '../evaluation/flag-rows.ts';

/**
 * Mutable in-memory flag provider.
 *
 * Flags can be added, removed, or replaced at runtime. Useful for tests and
 * dynamic flag management within a single process.
 *
 * @example
 * ```typescript
 * const provider = new MemoryProvider({
 *   'beta': { enabled: true },
 * });
 * provider.setFlag('new-feature', { enabled: false });
 * provider.removeFlag('beta');
 * provider.replaceFlags({ 'new-feature': { enabled: true } });
 * ```
 * @since 0.1.0
 */
export class MemoryProvider implements FlagProvider {
  readonly type = 'memory' as const;

  private readonly _flags: Map<string, FlagDefinition>;

  /**
   * @param initialFlags - The initial flag map; a map that is not a plain
   *   object, or a definition that is not of its documented form, is refused here
   * @throws {TypeError} When the map is not a plain object or a definition is malformed
   * @throws {RangeError} When a `percentage` is not a finite number
   */
  constructor(initialFlags?: Readonly<Record<string, FlagDefinition>>) {
    this._flags = new Map();
    if (initialFlags !== undefined) {
      this.addAll(readFlagMap('options.flags', initialFlags));
    }
  }

  /** Copies every checked definition into the store. */
  private addAll(flags: Readonly<Record<string, FlagDefinition>>): void {
    for (const [key, def] of Object.entries(flags)) {
      this._flags.set(key, def);
    }
  }

  /**
   * Evaluates the flag against the current flag map.
   *
   * @param flag - Flag name.
   * @param context - Targeting context.
   * @returns Whether the flag is enabled.
   */
  isEnabled(flag: string, context?: FlagContext): boolean {
    const def = this._flags.get(flag);
    return evaluateFlag(flag, def, context);
  }

  /**
   * Sets or updates a flag definition.
   *
   * @param name - Flag name.
   * @param def - Flag definition; refused before it is stored.
   * @throws {TypeError} When the definition is not of its documented form
   * @throws {RangeError} When its `percentage` is not a finite number
   */
  setFlag(name: string, def: FlagDefinition): void {
    const row = readFlagRow(`flags[${JSON.stringify(name)}]`, def);
    this._flags.set(name, row);
  }

  /**
   * Removes a flag by name.
   *
   * @param name - Flag name.
   */
  removeFlag(name: string): void {
    this._flags.delete(name);
  }

  /**
   * Replaces all flags with a new set.
   *
   * @param flags - The new flag map; every definition is checked before any
   *   flag of the store changes.
   * @throws {TypeError} When the map is not a plain object or a definition is malformed
   * @throws {RangeError} When a `percentage` is not a finite number
   */
  replaceFlags(flags: Readonly<Record<string, FlagDefinition>>): void {
    const checked = readFlagMap('flags', flags);
    this._flags.clear();
    this.addAll(checked);
  }

  /** No-op — in-memory store needs no startup. */
  async start(): Promise<void> {
    // nothing to do
  }

  /** No-op — in-memory store needs no shutdown. */
  async stop(): Promise<void> {
    // nothing to do
  }
}
