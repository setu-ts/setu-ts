/**
 * The address policy for outbound requests: one question — may a guarded
 * request reach this IP literal? — answered by `ipaddr.js`, never by a
 * Setu-written parser.
 *
 * The rule (plan D3): an IPv4-mapped IPv6 address is unmapped and judged as
 * IPv4; IPv4 passes only when `ipaddr.js` puts it in the `unicast` range;
 * IPv6 passes only when `unicast` AND inside `2000::/3`, the global unicast
 * prefix. Everything else — loopback, private, carrier-grade NAT, reserved
 * and benchmarking blocks, link-local, multicast, broadcast, the unspecified
 * address, mapped, NAT64 and local-use prefixes, 6to4, Teredo, documentation
 * space, and unparseable input — is refused.
 *
 * 6to4 (`2002::/16`) and Teredo (`2001::/32`) are refused as a consequence of
 * the range rule (neither is `unicast` to `ipaddr.js`); both embed IPv4
 * addresses, so a public-looking 6to4 or Teredo address can carry an internal
 * one — documented, not worked around.
 *
 * @module
 */

import ipaddr from 'ipaddr.js';

/** The IPv6 global-unicast prefix: an IPv6 address outside it is not public. */
const GLOBAL_UNICAST_V6 = ipaddr.parseCIDR('2000::/3');

/** True when the parsed address is the IPv6 half of the union. */
function isIPv6Address(address: ipaddr.IPv4 | ipaddr.IPv6): address is ipaddr.IPv6 {
  return address.kind() === 'ipv6';
}

/**
 * Answers whether an IP literal names an address outbound requests may reach.
 *
 * Unparseable input is refused: the guard cannot tell where it would connect,
 * so it must not connect. An IPv4-mapped IPv6 address is unmapped and judged
 * by its IPv4 half, so `::ffff:127.0.0.1` is refused as the loopback it is
 * while `::ffff:8.8.8.8` passes as the public address it carries.
 *
 * @param literal - An IPv4 or IPv6 address literal, without zone or brackets
 * @returns `true` only for public unicast space
 */
export function isPublicAddress(literal: string): boolean {
  return classifyAddress(literal) === null;
}

/**
 * Names the range an IP literal sits in, for refusal text.
 *
 * The `ipaddr.js` range name (`loopback`, `private`, `linkLocal`, `multicast`,
 * `6to4`, …), `'reserved'` for a `unicast`-ranged IPv6 address outside
 * `2000::/3` (the `::`-prefix space a hand-written literal like `::7f00:1`
 * hides in), or `'unparseable'` when `ipaddr.parse` rejects the input. A
 * public address is named `'unicast'`.
 *
 * @param literal - An IPv4 or IPv6 address literal, without zone or brackets
 * @returns The range name
 */
export function addressRangeOf(literal: string): string {
  return classifyAddress(literal) ?? 'unicast';
}

/**
 * Classifies one literal, answering `null` for a public address and the range
 * name for anything refused. One walk over `ipaddr.js` serves both exported
 * questions, so the two can never disagree.
 */
function classifyAddress(literal: string): string | null {
  let address: ipaddr.IPv4 | ipaddr.IPv6;
  try {
    address = ipaddr.parse(literal);
  } catch {
    return 'unparseable';
  }
  // An IPv4-mapped IPv6 address is judged as the IPv4 address it carries:
  // `::ffff:127.0.0.1` must refuse as 127.0.0.1, `::ffff:8.8.8.8` pass as 8.8.8.8.
  if (isIPv6Address(address) && address.isIPv4MappedAddress()) {
    address = address.toIPv4Address();
  }
  if (!isIPv6Address(address)) {
    const range = address.range();
    return range === 'unicast' ? null : range;
  }
  const range = address.range();
  if (range !== 'unicast') {
    return range;
  }
  return address.match(GLOBAL_UNICAST_V6) ? null : 'reserved';
}
