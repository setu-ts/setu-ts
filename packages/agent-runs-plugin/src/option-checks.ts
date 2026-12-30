import { AgentRunDefinitionError, optionChecks } from '@setu-ts/common';
import type { AgentRunsPluginOptions } from './plugin/agent-runs-plugin.ts';

/** Reads this package's option values. @since 0.15.0 */
export const checks: ReturnType<typeof optionChecks> = optionChecks('agent-runs-plugin');

/** Reads a run definition's values, refusing them as a definition error. @since 0.15.0 */
export const definitionChecks: ReturnType<typeof optionChecks> = optionChecks('agent-runs-plugin', {
  error: (message) => new AgentRunDefinitionError(message),
});

/** Resolved numeric options, shared by one service and every execution. @internal */
export type ResolvedOptions = Required<
  Omit<AgentRunsPluginOptions, 'store' | 'definitions' | 'background' | 'onApprovalPending'>
>;

const MAX_COUNT = 2_147_483_647;

/**
 * Validate all bounds synchronously, including clock-skew/renewal safety.
 * Durations that reach a runtime timer use `timerMs`; durations that are only
 * stored or compared use `number`.
 * @internal
 */
export function resolveOptions(options: Partial<AgentRunsPluginOptions>): ResolvedOptions {
  const resolved: ResolvedOptions = {
    leaseMs: checks.timerMs('leaseMs', options.leaseMs) ?? 30_000,
    maxClockSkewMs:
      checks.number('maxClockSkewMs', options.maxClockSkewMs, {
        min: 0,
        max: 60_000,
        integer: true,
      }) ?? 5_000,
    sweepIntervalMs:
      checks.timerMs('sweepIntervalMs', options.sweepIntervalMs, { zero: true }) ?? 5_000,
    sweepBatch:
      checks.number('sweepBatch', options.sweepBatch, { min: 1, max: MAX_COUNT, integer: true }) ??
      25,
    retentionMs:
      checks.number('retentionMs', options.retentionMs, {
        min: 1,
        max: MAX_COUNT,
        integer: true,
      }) ?? 86_400_000,
    flushIntervalMs: checks.timerMs('flushIntervalMs', options.flushIntervalMs) ?? 100,
    flushChunks:
      checks.number('flushChunks', options.flushChunks, {
        min: 1,
        max: MAX_COUNT,
        integer: true,
      }) ?? 64,
    maxLogBytes:
      checks.number('maxLogBytes', options.maxLogBytes, {
        min: 1,
        max: MAX_COUNT,
        integer: true,
      }) ?? 8 * 1024 * 1024,
    pollIntervalMs: checks.timerMs('pollIntervalMs', options.pollIntervalMs) ?? 250,
    maxInputBytes:
      checks.number('maxInputBytes', options.maxInputBytes, {
        min: 1,
        max: MAX_COUNT,
        integer: true,
      }) ?? 262_144,
    maxCrashes:
      checks.number('maxCrashes', options.maxCrashes, { min: 1, max: 1000, integer: true }) ?? 5,
  };
  if (resolved.leaseMs < 3 || resolved.leaseMs <= 3 * resolved.maxClockSkewMs)
    throw new TypeError("agent-runs-plugin: 'leaseMs' must exceed three 'maxClockSkewMs' margins.");
  return resolved;
}
