import { optionChecks } from '@setu-ts/common';
import { IdempotencyConfigurationError } from './errors.ts';

/** Reads this package's option values, refusing with {@linkcode IdempotencyConfigurationError}. @since 0.15.0 */
export const checks: ReturnType<typeof optionChecks> = optionChecks('idempotency-plugin', {
  // Every message starts "<owner>: '<option>'"; a list entry's index is left out.
  error: (message) =>
    new IdempotencyConfigurationError(message.replace(/^[^']*'([^'[]+).*$/s, '$1'), message),
});
