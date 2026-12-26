/**
 * Canonical text and numeric value of an IP address.
 *
 * Pure and dependency-free, so every package that compares, masks or publishes an address
 * goes through this one normalizer instead of a copy of its own.
 *
 * @module
 */

/**
 * An IPv4-mapped IPv6 address as `new URL` canonicalizes it: the embedded
 * IPv4 address is always rendered as two hexadecimal groups, whether the input
 * was written `::ffff:192.0.2.1`, `::ffff:c000:201` or `0:0:0:0:0:ffff:c000:201`.
 */
const CANONICAL_MAPPED_IPV4 = /^::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/;

/** The characters an IPv6 literal (including an embedded dotted quad) may contain. */
const IPV6_CHARS = /^[0-9A-Fa-f:.]{2,45}$/;

/**
 * Normalizes an address to one canonical form.
 *
 * 1. Any value containing `:` and only IPv6 characters is parsed as a bracketed
 *    IPv6 URL host, giving the canonical lowercase compressed form
 *    (`2001:DB8:0:0::1` → `2001:db8::1`).
 * 2. When that canonical form is IPv4-mapped (`::ffff:<hex>:<hex>`), it becomes
 *    the dotted IPv4 address, as the runtime adapters already emit for a mapped
 *    socket peer. Every spelling of one mapped address — dotted tail
 *    (`::ffff:192.0.2.1`), hexadecimal tail (`::ffff:c000:201`) or uncompressed
 *    — therefore yields one identity, `192.0.2.1`.
 * 3. Everything else — a dotted quad, a zone id such as `fe80::1%eth0`, an
 *    invalid literal such as `::ffff:999.1.1.1`, or garbage — is returned
 *    unchanged.
 *
 * @param value - An address as written by a runtime or a proxy
 * @returns The canonical form, or the input unchanged when it is not an address
 * @example
 * ```typescript
 * normalizeIp('2001:DB8:0:0::1'); // '2001:db8::1'
 * normalizeIp('::ffff:192.0.2.1'); // '192.0.2.1'
 * normalizeIp('fe80::1%eth0'); // 'fe80::1%eth0'
 * ```
 * @since 0.15.0
 */
export function normalizeIp(value: string): string {
  // Only IPv6 characters reach the URL parser: an attacker-written entry such as
  // `::1]@host/[x` must stay as written, never be rewritten into another value.
  if (!value.includes(':') || !IPV6_CHARS.test(value)) return value;
  let canonical: string;
  try {
    // With only IPv6 characters inside the brackets the parser either throws or
    // returns a bracketed IPv6 host, so stripping the brackets is always safe.
    canonical = new URL(`http://[${value}]`).hostname.slice(1, -1);
  } catch {
    // A zone id or a non-address stays exactly as written.
    return value;
  }
  if (!CANONICAL_MAPPED_IPV4.test(canonical)) return canonical;
  let address = 0;
  for (const group of canonical.slice('::ffff:'.length).split(':')) {
    address = address * 0x10000 + Number.parseInt(group, 16);
  }
  return [address >>> 24, (address >>> 16) & 0xff, (address >>> 8) & 0xff, address & 0xff].join(
    '.',
  );
}

/**
 * One side of an IPv6 address: the 1-to-4-digit hex groups between colons,
 * or `[]` for the side an empty half leaves behind (`::`, `::1`, `1::`).
 *
 * @param part - The text on one side of a `::`, if any
 * @returns The group values, or `null` when a group is not plain hex
 */
function parseIpv6Groups(part: string): number[] | null {
  if (part === '') {
    return [];
  }
  const values: number[] = [];
  for (const group of part.split(':')) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) {
      return null;
    }
    values.push(Number.parseInt(group, 16));
  }
  return values;
}

/**
 * Expands a canonical IPv6 address to its 128-bit numeric value.
 *
 * `::` expands to the zero groups it stands for, so a configured range and a
 * candidate can be compared and masked as one number — that is what lets
 * `2001:db8::/32` decide whether `2001:db8:ffff::1` is inside it. The input is
 * the canonical form {@linkcode normalizeIp} publishes: lowercase, compressed,
 * without a zone or a dotted tail. Everything else — a dotted IPv4, a zone id,
 * two `::`, a group that is not one to four hex digits, a ninth group, garbage
 * — is `null`.
 *
 * @param canonical - A canonical IPv6 address, as {@linkcode normalizeIp} writes it
 * @returns The 128-bit value, or `null` when the input is not an IPv6 address
 * @example
 * ```typescript
 * ipv6ToBigInt(normalizeIp('2001:DB8::1')); // 0x20010db8000000000000000000000001n
 * ipv6ToBigInt('192.0.2.1'); // null
 * ```
 * @since 0.15.0
 */
export function ipv6ToBigInt(canonical: string): bigint | null {
  // A dotted quad never reaches the expansion: `:` is required and only hex
  // digits and colons may follow, so `1.2.3.4`, a zone id and attacker-written
  // text are refused here rather than misread as groups.
  if (!canonical.includes(':') || !/^[0-9a-f:]+$/i.test(canonical)) {
    return null;
  }
  const halves = canonical.split('::');
  if (halves.length > 2) {
    return null;
  }
  const head = parseIpv6Groups(halves[0]);
  const tail = halves.length === 2 ? parseIpv6Groups(halves[1]) : [];
  if (head === null || tail === null) {
    return null;
  }
  const groups = [...head, ...tail];
  // `::` stands for at least one zero group, so the two halves together may
  // carry at most seven; an address without one carries exactly eight.
  if (halves.length === 2 ? groups.length > 7 : groups.length !== 8) {
    return null;
  }
  let value = 0n;
  // The zero groups `::` stands for sit between the two halves; a full
  // address needs no padding.
  for (const group of [...head, ...Array<number>(8 - groups.length).fill(0), ...tail]) {
    value = (value << 16n) | BigInt(group);
  }
  return value;
}
