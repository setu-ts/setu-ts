import { observeRefusedInput, optionChecks } from '@setu-ts/common/checks';

/** Configuration checks for SDK clients.
 * @since 0.15.0
 */
export const checks: ReturnType<typeof optionChecks> = optionChecks('sdk');

/** Checks for request arguments with fixed error messages.
 * @since 0.15.0
 */
export const requestChecks: ReturnType<typeof optionChecks> = optionChecks('sdk', {
  error: (message, kind) => {
    const rule = message.split('; received ', 1)[0];
    return kind === 'range' ? new RangeError(rule) : new TypeError(rule);
  },
});

/** Reads an absolute endpoint with an allowed protocol and no credentials.
 * `base` resolves a relative address where the platform has a page address.
 * @since 0.15.0
 */
export function endpoint(
  name: string,
  value: unknown,
  protocols: readonly string[],
  base?: string,
): { url: URL; address: string } {
  const address = checks.required.text(name, value);
  const message = `sdk: '${name}' must be an absolute ${protocols.join(' or ')} URL without credentials.`;
  let url: URL;
  try {
    url = new URL(address, base);
  } catch {
    throw new TypeError(message);
  }
  if (!protocols.includes(url.protocol) || url.username || url.password) {
    throw new TypeError(message);
  }
  return { url, address };
}

/** Reads a supplied fetch and calls it without a receiver.
 * Browsers and workers refuse the platform fetch on any receiver but the global one.
 * @since 0.15.0
 */
export function suppliedFetch(
  value: ((input: RequestInfo, init?: RequestInit) => Promise<Response>) | undefined,
): ((input: RequestInfo, init?: RequestInit) => Promise<Response>) | undefined {
  return checks.func('fetch', value)?.bind(undefined);
}

/** Reads the reconnect timers within the portable timer range before connecting.
 * @since 0.15.0
 */
export function reconnectOptions(
  options:
    | {
        readonly maxAttempts?: number;
        readonly delayMs?: number;
        readonly maxDelayMs?: number;
      }
    | undefined,
): { maxAttempts?: number; delayMs?: number; maxDelayMs?: number } | undefined {
  options = checks.object('reconnect', options);
  if (options === undefined) return undefined;
  const maxAttempts = checks.number('reconnect.maxAttempts', options.maxAttempts, {
    min: 0,
    integer: true,
  });
  const bounds = { min: 0, max: 2_147_483_647 };
  const delayMs = checks.number('reconnect.delayMs', options.delayMs, bounds);
  const maxDelayMs = checks.number('reconnect.maxDelayMs', options.maxDelayMs, bounds);
  return {
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
    ...(delayMs === undefined ? {} : { delayMs }),
    ...(maxDelayMs === undefined ? {} : { maxDelayMs }),
  };
}

/** Snapshots a HeadersInit without coercing record or list values.
 * Undefined record entries are omitted.
 * @since 0.15.0
 */
export function readHeaders(value: HeadersInit | undefined, replace = false): Headers | undefined {
  if (value === undefined) return undefined;
  if (value instanceof Headers) return new Headers(value);
  const read: unknown[] = [value];
  try {
    return copyHeaders(value, replace, read);
  } catch (refusal) {
    observeRefusedInput(read);
    throw refusal;
  }
}

/** Copies the headers, adding the entries it reads to `read` for a refusal. */
function copyHeaders(
  value: Exclude<HeadersInit, Headers>,
  replace: boolean,
  read: unknown[],
): Headers {
  const result = new Headers();
  const add = (key: unknown, entry: unknown): void => {
    if (typeof key !== 'string' || typeof entry !== 'string') {
      throw new TypeError("sdk: 'headers' must contain string names and values.");
    }
    try {
      if (replace) result.set(key, entry);
      else result.append(key, entry);
    } catch {
      throw new TypeError("sdk: 'headers' must contain valid HTTP names and values.");
    }
  };
  if (Array.isArray(value)) {
    // Entry by entry: a wrong one is refused before the rest of the list is read.
    for (const entry of value as readonly unknown[]) {
      read.push(entry);
      if (!Array.isArray(entry) || entry.length !== 2) {
        throw new TypeError("sdk: 'headers' must contain name and value pairs.");
      }
      add(entry[0], entry[1]);
    }
  } else {
    const record = replace ? value : checks.required.record('headers', value);
    const entries = Object.entries(record);
    read.push(entries);
    for (const [key, entry] of entries) {
      if (entry !== undefined) add(key, entry);
    }
  }
  return result;
}
