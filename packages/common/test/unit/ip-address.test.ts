import { describe, expect, it } from 'vitest';
import { ipv6ToBigInt, normalizeIp } from '../../src/index.ts';

describe('ipv6ToBigInt', () => {
  it('expands a canonical IPv6 address to its 128-bit value', () => {
    for (const [input, expected] of [
      ['::', 0n],
      ['::1', 1n],
      ['1:2:3:4:5:6:7:8', 0x00010002000300040005000600070008n],
      ['2001:db8::1', 0x20010db8000000000000000000000001n],
      // A compressed middle: the `::` stands for the four zero groups.
      ['2001:db8:ffff::1', 0x20010db8ffff00000000000000000001n],
      // Upper case behaves as lower case.
      ['2001:DB8::1', 0x20010db8000000000000000000000001n],
      ['::ffff:0:1', 0xffff00000001n],
    ] as const) {
      expect(ipv6ToBigInt(input), input).toBe(expected);
    }
  });

  it('returns null for anything that is not an IPv6 address', () => {
    for (const input of [
      // A dotted quad is IPv4, and a zone id is not a canonical address.
      '1.2.3.4',
      'not-an-ip',
      'fe80::1%eth0',
      'g::1',
      // Two `::`, a stray empty group, a seventh group, a ninth group, and
      // eight explicit groups beside a `::` (which must stand for one or more).
      ':::1',
      '2001:db8::1::2',
      '1:2:3:4:5:6:7',
      '1:2:3:4:5:6:7:8:9',
      '1:2:3:4:5:6:7:8::',
      '',
      ':',
    ]) {
      expect(ipv6ToBigInt(input), input).toBeNull();
    }
  });
});

describe('normalizeIp', () => {
  it('unmaps IPv4-mapped IPv6 and canonicalizes other IPv6 forms', () => {
    const cases: readonly (readonly [string, string])[] = [
      ['::ffff:198.51.100.7', '198.51.100.7'],
      ['::FFFF:198.51.100.7', '198.51.100.7'],
      // The hexadecimal-tail and uncompressed spellings of one mapped address
      // are the same identity as the dotted-tail spelling.
      ['::ffff:c633:6407', '198.51.100.7'],
      ['::FFFF:C633:6407', '198.51.100.7'],
      ['0:0:0:0:0:ffff:c633:6407', '198.51.100.7'],
      ['::ffff:0:1', '0.0.0.1'],
      // `::ffff:0:a.b.c.d` (IPv4-translated) and `::a.b.c.d` are not mapped.
      ['::ffff:0:198.51.100.7', '::ffff:0:c633:6407'],
      ['2001:DB8:0:0::1', '2001:db8::1'],
      ['::1', '::1'],
      ['198.51.100.7', '198.51.100.7'],
      ['fe80::1%eth0', 'fe80::1%eth0'],
      ['not-an-ip', 'not-an-ip'],
      // The dotted quad is invalid, so the URL parser refuses it: the value
      // stays as written.
      ['::ffff:999.1.1.1', '::ffff:999.1.1.1'],
      // Attacker-written entries with URL syntax never reach the URL parser, so
      // they cannot be rewritten into some other host or address.
      ['::1]@evil.example/[x', '::1]@evil.example/[x'],
      ['::1]:80', '::1]:80'],
      [`${'1:'.repeat(30)}1`, `${'1:'.repeat(30)}1`],
    ];
    for (const [input, expected] of cases) {
      expect(normalizeIp(input), input).toBe(expected);
    }
  });

  it('agrees with the documented examples', () => {
    expect(normalizeIp('2001:DB8:0:0::1')).toBe('2001:db8::1');
    expect(normalizeIp('::ffff:192.0.2.1')).toBe('192.0.2.1');
    expect(normalizeIp('fe80::1%eth0')).toBe('fe80::1%eth0');
    expect(ipv6ToBigInt(normalizeIp('2001:DB8::1'))).toBe(0x20010db8000000000000000000000001n);
    expect(ipv6ToBigInt('192.0.2.1')).toBeNull();
  });
});
