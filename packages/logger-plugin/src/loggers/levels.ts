/**
 * The levels a logger accepts, in one list every option check reads.
 *
 * @module
 * @since 0.15.0
 */
import type { LogLevel } from '@setu-ts/common';

/** Every {@linkcode LogLevel}, from the most to the least severe. */
export const LOG_LEVELS: readonly LogLevel[] = Object.freeze([
  'fatal',
  'error',
  'warn',
  'info',
  'debug',
  'trace',
]);
