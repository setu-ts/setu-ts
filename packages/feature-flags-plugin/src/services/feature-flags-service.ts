/**
 * Feature flag service implementing the committed `IFeatureFlags` contract.
 *
 * @module
 */

import type { CallbackAnswers, FlagContext, IFeatureFlags, ILogger } from '@setu-ts/common';
import { callbackAnswers } from '@setu-ts/common';
import type { FlagProvider, FlagProviderStatus } from '../interfaces/index.ts';

/**
 * Feature flag service that delegates to a single `FlagProvider`.
 *
 * Implements the synchronous `IFeatureFlags` contract; the provider owns a
 * cached snapshot and refreshes it out of band via its own async lifecycle.
 *
 * Only `true` is on. The synchronous {@linkcode FeatureFlagService.isEnabled}
 * answers `true` only for exactly `true`: any other answer is off, and an
 * answer that is not a boolean is logged once per service. The asynchronous
 * {@linkcode FeatureFlagService.isEnabledAsync} awaits the provider's answer,
 * a promise from the synchronous evaluation included, and is on only when it
 * resolves to `true`.
 *
 * @example
 * ```typescript
 * const service = new FeatureFlagService(provider);
 * await service.start();
 * const on = service.isEnabled('new-dashboard', { userId: 'u1' });
 * await service.stop();
 * ```
 * @since 0.1.0
 */
export class FeatureFlagService implements IFeatureFlags {
  private readonly _provider: FlagProvider;
  /** Reads the provider's synchronous answer; one per service, so its line is logged once. */
  private readonly _answers: CallbackAnswers;

  /**
   * @param provider - The flag provider
   * @param logger - Receives the one warning per service about an answer that
   *   is not a boolean (since 0.15.0)
   */
  constructor(provider: FlagProvider, logger?: ILogger) {
    this._provider = provider;
    this._answers = callbackAnswers('feature-flags-plugin', 'isEnabled', () => logger);
  }

  /**
   * Evaluates whether a flag is enabled.
   *
   * @param flag - Flag name.
   * @param context - Targeting context.
   * @returns `true` only when the provider answers exactly `true`; unknown flags → `false`.
   */
  isEnabled(flag: string, context?: FlagContext): boolean {
    const answer: unknown = this._provider.isEnabled(flag, context);
    // A promise from a synchronous provider is observed and is off.
    return this._answers.yesNo(answer, false);
  }

  /**
   * Evaluates a flag, awaiting the provider when it can answer asynchronously.
   *
   * Both entry points funnel through the SAME provider instance, so a
   * configured option — `fallbackValue` above all — governs identically whether
   * a caller reaches for the synchronous or the asynchronous method. A provider
   * with no async path resolves its synchronous evaluation, which for a purely
   * local snapshot is already the correct answer.
   *
   * @param flag - Flag name.
   * @param context - Targeting context.
   * @returns `true` only when the awaited answer is exactly `true`; unknown flags → `false`.
   * @since 0.2.0
   */
  async isEnabledAsync(flag: string, context?: FlagContext): Promise<boolean> {
    const asyncEval = this._provider.isEnabledAsync;
    const answer: unknown =
      asyncEval === undefined
        ? await this._provider.isEnabled(flag, context)
        : await asyncEval.call(this._provider, flag, context);
    return answer === true;
  }

  /**
   * Starts the underlying provider (pulls initial state).
   */
  async start(): Promise<void> {
    await this._provider.start();
  }

  /**
   * Stops the underlying provider (releases timers / connections).
   */
  async stop(): Promise<void> {
    await this._provider.stop();
  }

  /**
   * Forwards the provider's optional health status.
   *
   * @returns Status when the provider exposes `status()`, else `undefined`.
   */
  status(): FlagProviderStatus | undefined {
    return this._provider.status?.();
  }
}
