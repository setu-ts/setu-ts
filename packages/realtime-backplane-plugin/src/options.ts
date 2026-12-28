/**
 * Checks on the options the realtime backplane receives.
 *
 * @module
 */
import { optionChecks } from '@setu-ts/common';
import type {
  BackplaneCommonOptions,
  RealtimeBackplanePluginOptions,
  RedisBackplaneOptions,
} from './interfaces/index.ts';
import { DEFAULT_REDIS_COMMAND_TIMEOUT_MS } from './interfaces/index.ts';

/** The checks for this package's own options. */
export const checks: ReturnType<typeof optionChecks> = optionChecks('realtime-backplane-plugin');

/** Largest bound a runtime timer accepts; a larger one fires at once. */
const MAX_TIMER_MS = 2_147_483_647;

/** What the transport calls on each of the two Redis clients. */
const CLIENT_METHODS = ['publish', 'subscribe', 'unsubscribe', 'on', 'off', 'quit'] as const;

/**
 * Checks `maxFrameAgeMs`, for the options and for the frame filter itself.
 *
 * @param value - The age as given; left out means `0`
 * @returns The age in milliseconds; `0` disables the filter
 * @throws {RangeError} When it is not a number from 0 to 2147483647
 */
export function resolveMaxFrameAgeMs(value: number = 0): number {
  if (!Number.isFinite(value) || value < 0 || value > MAX_TIMER_MS)
    throw new RangeError('realtime-backplane maxFrameAgeMs must be a number from 0 to 2147483647');
  return value;
}

/**
 * Checks the Redis options, for the plugin and for `RedisBackplane` itself.
 *
 * @param options - The options as given
 * @returns The command bound in milliseconds; `0` means unbounded
 * @throws {TypeError} When an option has the wrong type, or a client lacks a method
 * @throws {RangeError} When a time is out of its range
 * @throws {Error} When only one of the two clients is given, or neither a client nor a `url`
 */
export function resolveRedisOptions(options: RedisBackplaneOptions): number {
  checks.required.object('options', options);
  const hasClient = options.client !== undefined;
  const hasSubscriber = options.subscriber !== undefined;

  if (hasClient !== hasSubscriber) {
    throw new Error(
      'realtime-backplane: the redis transport needs BOTH options.client and ' +
        'options.subscriber. A Redis connection in subscriber mode refuses every ' +
        'other command, so one connection cannot both publish and subscribe.',
    );
  }
  if (!hasClient && (options.url === undefined || options.url === '')) {
    throw new Error(
      'realtime-backplane: the redis transport requires options.url when no ' +
        'client/subscriber pair is injected',
    );
  }
  checks.text('url', options.url);
  for (const key of ['client', 'subscriber'] as const) {
    const client = checks.object(key, options[key]);
    if (client === undefined) continue;
    for (const method of CLIENT_METHODS) checks.required.func(`${key}.${method}`, client[method]);
  }
  const module = checks.object('module', options.module);
  if (module !== undefined) checks.required.func('module.create', module.create);
  checks.object('connectionErrorReporter', options.connectionErrorReporter);
  resolveMaxFrameAgeMs(options.maxFrameAgeMs);

  const { commandTimeoutMs = DEFAULT_REDIS_COMMAND_TIMEOUT_MS } = options;
  // `NaN` (what `Number(env.X)` yields for an unset variable) would otherwise
  // reach ioredis and silently disable the bound this option exists for.
  if (
    typeof commandTimeoutMs !== 'number' ||
    !Number.isFinite(commandTimeoutMs) ||
    commandTimeoutMs < 0 ||
    commandTimeoutMs > MAX_TIMER_MS
  ) {
    // Fixed and value-free: the refused value is never echoed (it may be a
    // mis-assigned secret) and never converted, so no caller code runs here.
    throw new RangeError(
      'realtime-backplane: options.commandTimeoutMs must be a number from 0 to ' +
        `${MAX_TIMER_MS} (0 disables the bound)`,
    );
  }
  return commandTimeoutMs;
}

/**
 * Checks the options of whichever transport they select, for
 * `RealtimeBackplanePlugin` and for `createBackplane`.
 *
 * @param options - The options as given
 * @returns Nothing
 * @throws {TypeError} When an option has the wrong type, the transport is unknown, or a
 *   custom `instance` or a Redis client lacks a method
 * @throws {RangeError} When a time is out of its range
 * @throws {Error} When the Redis options name no usable connection
 */
export function checkBackplaneOptions(options: RealtimeBackplanePluginOptions): void {
  checks.required.object('options', options);
  checks.oneOf('transport', options.transport, ['memory', 'messaging', 'redis', 'custom']);
  if (options.transport === 'custom') {
    const { instance } = options;
    // A function that carries the methods works and stays accepted.
    if (typeof instance !== 'function') {
      checks.required.object('instance', instance);
    }
    for (const method of ['connect', 'publish', 'subscribe', 'close'] as const) {
      checks.required.func(`instance.${method}`, instance[method]);
    }
    checks.func('instance.isHealthy', instance.isHealthy);
    return;
  }
  const common: BackplaneCommonOptions = options;
  checks.func('onHandlerError', common.onHandlerError);
  checks.boolean('localNotice', common.localNotice);
  checks.text('topic', common.topic);
  checks.text('origin', common.origin);
  if (options.transport === 'redis') resolveRedisOptions(options);
  else if (options.transport === 'messaging') resolveMaxFrameAgeMs(options.maxFrameAgeMs);
  else checks.text('bus', options.bus);
}
