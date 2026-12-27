/**
 * Checks on the job a `WorkersQueue` is handed.
 *
 * `queue-plugin` holds its own copy of these rules, because no plugin may
 * import another one (AI_GUIDELINES §2.2). NOT exported from `src/index.ts`.
 *
 * @module
 */
import { describeValueKind, optionChecks } from '@setu-ts/common';
import type { AddJobOptions } from '@setu-ts/common';

const checks = optionChecks('cloudflare-plugin');
const CONTROL = /\p{Cc}/u;

/**
 * Refuses a job name that is not text, is blank, or holds a control character.
 *
 * @param name - The value given as a name
 * @throws {TypeError} When the value cannot name a job
 * @internal
 */
export function checkJobName(name: unknown): void {
  if (typeof name === 'string' && name.trim() !== '' && !CONTROL.test(name)) return;
  throw new TypeError(
    "cloudflare-plugin: 'name' must be a job name: non-blank text without control characters; " +
      `received ${typeof name === 'string' ? 'other text' : describeValueKind(name)}`,
  );
}

/**
 * Refuses a job that would be sent and then never run, or run without its
 * payload: a bad name, a payload JSON has no form for, or wrong options. The
 * times and the priority have their own checks in `WorkersQueue`.
 *
 * @param name - The job name as given
 * @param data - The payload as given
 * @param options - The options as given
 * @returns The checked `maxAttempts` and a frozen copy of the headers
 * @throws {TypeError} When the name, the payload, the options or a header has the wrong type
 * @throws {RangeError} When `maxAttempts` is not a whole number of at least `1`
 * @internal
 */
export function checkJob(
  name: unknown,
  data: unknown,
  options: AddJobOptions | undefined,
): Record<'maxAttempts', AddJobOptions['maxAttempts']> &
  Record<'headers', AddJobOptions['headers']> {
  checkJobName(name);
  const toJson = (data as { readonly toJSON?: unknown } | null | undefined)?.toJSON;
  // Only a value's own `toJSON` can turn an object into nothing. It is given the
  // name of its property, which is `data` in every message.
  let written = data;
  if (typeof toJson === 'function') written = JSON.stringify({ data }) === '{}' ? undefined : null;
  if (written === undefined || typeof written === 'function' || typeof written === 'symbol') {
    throw new TypeError(
      `cloudflare-plugin: 'data' must be a value JSON can write; received ${describeValueKind(data)}. ` +
        'Use null for a job without data.',
    );
  }
  const given = checks.object('options', options);
  const maxAttempts = checks.number('options.maxAttempts', given?.maxAttempts, {
    min: 1,
    integer: true,
  });
  const headers = checks.record<string>('options.headers', given?.headers);
  // Every wrong header is described, so that no refused promise is left unread.
  const [wrong] = Object.entries<unknown>(headers ?? {})
    .filter(([, value]) => typeof value !== 'string')
    .map(([header, value]) => [header, describeValueKind(value)]);
  if (wrong !== undefined) {
    throw new TypeError(
      `cloudflare-plugin: 'options.headers.${wrong[0]}' must be text; received ${wrong[1]}`,
    );
  }
  return { maxAttempts, headers };
}
