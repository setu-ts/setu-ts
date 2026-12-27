/** The network a client address belongs to, for keys that count a whole network. @module */
import { ipv6ToBigInt, normalizeIp } from '@setu-ts/common';

/** The IPv6 network the default rate-limit key counts when no length is configured: one `/64`. */
export const DEFAULT_IPV6_PREFIX = 64;

/** The smallest and the largest IPv6 prefix length a key can count. */
const MIN_IPV6_PREFIX = 32;
const MAX_IPV6_PREFIX = 128;

/** The top 96 bits of `64:ff9b::/96`, the well-known IPv4/IPv6 translation prefix (RFC 6052). */
const NAT64_TOP_96 = (0x64n << 80n) | (0xff9bn << 64n);
/** The top 96 bits of `::ffff:0:0:0/96`, an IPv4 address translated into IPv6 (RFC 2765). */
const TRANSLATED_TOP_96 = 0xffffn << 16n;
/** The top 16 bits of a 6to4 address (RFC 3056), `2002::/16`. */
const SIX_TO_FOUR_TOP_16 = 0x2002n;
/** A 6to4 address carries an IPv4 address in its next 32 bits, so its network ends at `/48`. */
const SIX_TO_FOUR_MAX_PREFIX = 48;

const IPV6_BITS = 128n;
const LOW_32_BITS = 0xffffffffn;

/**
 * Checks an IPv6 prefix length.
 * @param prefix - The configured length
 * @param source - The function or option name the error reports
 * @returns The same length
 * @throws {RangeError} Unless the length is an integer from 32 to 128
 */
export function assertIpv6Prefix(prefix: number, source: string): number {
  if (!Number.isInteger(prefix) || prefix < MIN_IPV6_PREFIX || prefix > MAX_IPV6_PREFIX) {
    throw new RangeError(`${source}: ipv6Prefix must be an integer from 32 to 128`);
  }
  return prefix;
}

/** Writes the low 32 bits of a value as a dotted IPv4 address. */
function dottedQuad(value: bigint): string {
  const number = Number(value & LOW_32_BITS);
  return [number >>> 24, (number >>> 16) & 0xff, (number >>> 8) & 0xff, number & 0xff].join('.');
}

/** Writes an IPv6 value as canonical text, compressed the way {@linkcode normalizeIp} compresses. */
function canonicalIpv6(value: bigint): string {
  const groups: string[] = [];
  for (let shift = 112; shift >= 0; shift -= 16) {
    groups.push(((value >> BigInt(shift)) & 0xffffn).toString(16));
  }
  return normalizeIp(groups.join(':'));
}

/**
 * Answers the network a client address belongs to, in canonical text.
 *
 * An IPv6 address answers its network as `<masked address>/<prefix>`, for example
 * `2001:db8:1:2::/64`, so every address of one network shares a key. A 6to4 address
 * (`2002::/16`) embeds an IPv4 address, so its network is at most a `/48`. An address in
 * `64:ff9b::/96` (NAT64) or `::ffff:0:0:0/96` (IPv4-translated) answers the IPv4 address
 * it stands for, because that is the same client as the IPv4 caller.
 *
 * An IPv4 address, an IPv4-mapped one (`::ffff:a.b.c.d` becomes `a.b.c.d`) and text that is
 * no address at all answer without a prefix. A zone id (`fe80::1%eth0`) names an interface,
 * not a client: it is removed first.
 *
 * @param address - The client address as a runtime or proxy published it
 * @param ipv6Prefix - The network length an IPv6 client is counted by, from 32 to 128
 * @returns The network or address, in canonical text
 * @throws {RangeError} Unless `ipv6Prefix` is an integer from 32 to 128
 * @example
 * ```typescript
 * clientNetwork('2001:db8:1:2::abcd', 64); // '2001:db8:1:2::/64'
 * clientNetwork('::FFFF:C000:201', 64); // '192.0.2.1'
 * clientNetwork('192.0.2.1', 48); // '192.0.2.1'
 * ```
 * @since 0.15.0
 */
export function clientNetwork(address: string, ipv6Prefix: number): string {
  assertIpv6Prefix(ipv6Prefix, 'clientNetwork');
  const zone = address.indexOf('%');
  const text = zone === -1 ? address : address.slice(0, zone);
  const normalized = normalizeIp(text);
  const value = ipv6ToBigInt(normalized);
  if (value === null) {
    // Not an IPv6 address. `normalizeIp` rewrites only a mapped address, so text it left
    // alone is answered as it came, zone included.
    return normalized === text ? address : normalized;
  }
  const top96 = value >> 32n;
  if (top96 === NAT64_TOP_96 || top96 === TRANSLATED_TOP_96) return dottedQuad(value);
  const prefix =
    value >> 112n === SIX_TO_FOUR_TOP_16
      ? Math.min(ipv6Prefix, SIX_TO_FOUR_MAX_PREFIX)
      : ipv6Prefix;
  const mask = ((1n << BigInt(prefix)) - 1n) << (IPV6_BITS - BigInt(prefix));
  return `${canonicalIpv6(value & mask)}/${prefix}`;
}
