/**
 * Which broker addresses the CLI may copy into committed files.
 *
 * @module
 */

import { TRANSPORT_MODULE } from './transport-module.ts';

/**
 * Whether an address is only a scheme, host, port and path, or a list of those, so it can be
 * copied into committed files. A user, password, query or anything unexpected may be a credential.
 *
 * @param address - The address as given
 * @returns `true` when it may be written to a file Git keeps
 */
export function isPlainAddress(address: string): boolean {
  const plain =
    /^(?:[a-z][a-z\d+.-]*:\/\/)?(?:[\w.-]+|\[[\da-f:.]+\])(?::\d{1,5})?(?:\/[\w.%-]*)*$/i;
  return address.split(',').every((part) => plain.test(part.trim()));
}

/**
 * Why a `--broker-url` value is refused. The value itself is never quoted.
 *
 * @param address - The flag's value
 * @param variable - The environment variable the broker's address is read from
 * @returns The refusal, or `undefined` when the address may be recorded
 */
export function brokerAddressRefusal(address: string, variable: string): string | undefined {
  if (isPlainAddress(address)) return undefined;
  return (
    `--broker-url takes only a scheme, host, port and path, such as redis://cache.internal:6379: ` +
    `it is written to setu.workspace.json and to each member's ${TRANSPORT_MODULE}, which Git keeps. ` +
    `For an address with a user, password or query, leave the flag out and set ${variable} ` +
    `in each member's .env and in your secret store.`
  );
}
