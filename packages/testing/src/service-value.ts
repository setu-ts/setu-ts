import { describeValueKind } from '@setu-ts/common';

/**
 * Refuses a missing replacement service: registered as given, it would only
 * fail where the code under test first uses it.
 *
 * @param service - The replacement service as given
 * @throws {TypeError} When it is `undefined` or `null`
 * @internal
 */
export function requireService(service: unknown): void {
  if (service === undefined || service === null) {
    throw new TypeError(
      `testing: 'service' must be the object to register; received ${describeValueKind(service)}.`,
    );
  }
}
