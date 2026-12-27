import { describe, expect, it } from 'vitest';
import {
  assertIpv6Prefix,
  clientNetwork,
  DEFAULT_IPV6_PREFIX,
} from '../../src/utils/client-network.ts';

describe('clientNetwork', () => {
  it('answers one key for every address of a network and another for the next network', () => {
    const oneNetwork = [
      '2001:db8:1:2::1',
      '2001:db8:1:2:ffff:ffff:ffff:ffff',
      '2001:db8:1:2:0:0:0:0',
      '2001:DB8:0001:0002:0000:0000:0000:0001',
    ];
    for (const address of oneNetwork)
      expect(clientNetwork(address, 64), address).toBe('2001:db8:1:2::/64');
    const nextNetwork = ['2001:db8:1:3::1', '2001:db8:2:2::1', '2001:db8:1:1:ffff::1'];
    const keys = new Set(nextNetwork.map((address) => clientNetwork(address, 64)));
    expect(keys).toEqual(new Set(['2001:db8:1:3::/64', '2001:db8:2:2::/64', '2001:db8:1:1::/64']));
    expect(keys.has('2001:db8:1:2::/64')).toBe(false);
  });

  it('masks to the configured prefix length', () => {
    const cases: readonly (readonly [number, string, string])[] = [
      [32, '2001:db8:aaaa:bbbb:cccc:dddd:eeee:ffff', '2001:db8::/32'],
      [48, '2001:db8:aaaa:bbbb::1', '2001:db8:aaaa::/48'],
      [56, '2001:db8:aaaa:bbbb::1', '2001:db8:aaaa:bb00::/56'],
      [64, '2001:db8:aaaa:bbbb::1', '2001:db8:aaaa:bbbb::/64'],
      [96, '2001:db8:aaaa:bbbb:cccc:dddd::1', '2001:db8:aaaa:bbbb:cccc:dddd::/96'],
      [128, '2001:db8::1', '2001:db8::1/128'],
    ];
    for (const [prefix, address, expected] of cases) {
      expect(clientNetwork(address, prefix), `${address}/${prefix}`).toBe(expected);
    }
  });

  it('reads upper-case and uncompressed spellings as the same network', () => {
    for (const address of ['2001:DB8:0:0:0:0:0:1', '2001:db8::1', '2001:db8:0::1']) {
      expect(clientNetwork(address, 64), address).toBe('2001:db8::/64');
    }
    expect(clientNetwork('0:0:0:0:0:0:0:1', 64)).toBe(clientNetwork('::1', 64));
  });

  it('drops a zone id, which names an interface rather than a client', () => {
    expect(clientNetwork('fe80::1%eth0', 64)).toBe('fe80::/64');
    expect(clientNetwork('fe80::1%25eth0', 64)).toBe('fe80::/64');
    expect(clientNetwork('fe80::1%', 64)).toBe('fe80::/64');
  });

  it('answers the IPv4 address a mapped, translated or NAT64 address stands for', () => {
    // The same client as the IPv4 caller 192.0.2.1, however it is written.
    for (const address of [
      '::ffff:192.0.2.1',
      '::FFFF:C000:201',
      '0:0:0:0:0:ffff:c000:201',
      '::ffff:0:192.0.2.1',
      '::ffff:0:c000:201',
      '0:0:0:0:ffff:0:c000:201',
      '64:ff9b::192.0.2.1',
      '64:ff9b::c000:201',
      '0064:ff9b:0000:0000:0000:0000:c000:0201',
    ]) {
      expect(clientNetwork(address, 64), address).toBe('192.0.2.1');
    }
    // A prefix length never applies to them, and neither does the zone rule.
    expect(clientNetwork('::ffff:192.0.2.1', 128)).toBe('192.0.2.1');
    expect(clientNetwork('64:ff9b::192.0.2.1', 32)).toBe('192.0.2.1');
    // One bit outside the two prefixes is an ordinary IPv6 address.
    expect(clientNetwork('64:ff9c::c000:201', 64)).toBe('64:ff9c::/64');
    expect(clientNetwork('2001:db8::ffff:0:c000:201', 64)).toBe('2001:db8::/64');
  });

  it('ends a 6to4 network at /48, where its embedded IPv4 address ends', () => {
    for (const [prefix, expected] of [
      [32, '2002:c000::/32'],
      [40, '2002:c000:200::/40'],
      [48, '2002:c000:201::/48'],
      [56, '2002:c000:201::/48'],
      [64, '2002:c000:201::/48'],
      [128, '2002:c000:201::/48'],
    ] as const) {
      expect(clientNetwork('2002:c000:201:1234:5678::1', prefix), String(prefix)).toBe(expected);
    }
    // Another embedded IPv4 address is another network.
    expect(clientNetwork('2002:c000:202::1', 64)).toBe('2002:c000:202::/48');
    // 2002 is only a 6to4 marker in the first 16 bits.
    expect(clientNetwork('2001:db8:2002:c000:201::1', 64)).toBe('2001:db8:2002:c000::/64');
  });

  it('counts the loopback address as an ordinary IPv6 address', () => {
    expect(clientNetwork('::1', 64)).toBe('::/64');
    expect(clientNetwork('::1', 128)).toBe('::1/128');
    expect(clientNetwork('::', 64)).toBe('::/64');
  });

  it('answers an IPv4 address and text that is no address as written, without a prefix', () => {
    const cases: readonly (readonly [string, string])[] = [
      ['192.0.2.1', '192.0.2.1'],
      ['255.255.255.255', '255.255.255.255'],
      ['010.1.2.3', '010.1.2.3'],
      ['unknown', 'unknown'],
      ['', ''],
      ['<script>', '<script>'],
      ['::ffff:999.1.1.1', '::ffff:999.1.1.1'],
      ['2001:db8::1]', '2001:db8::1]'],
      // Text that is no address keeps the zone it came with.
      ['unknown%eth0', 'unknown%eth0'],
    ];
    for (const [address, expected] of cases) {
      expect(clientNetwork(address, 64), JSON.stringify(address)).toBe(expected);
      expect(clientNetwork(address, 128), JSON.stringify(address)).toBe(expected);
    }
  });

  it('is documented by its examples', () => {
    expect(clientNetwork('2001:db8:1:2::abcd', 64)).toBe('2001:db8:1:2::/64');
    expect(clientNetwork('::FFFF:C000:201', 64)).toBe('192.0.2.1');
    expect(clientNetwork('192.0.2.1', 48)).toBe('192.0.2.1');
  });

  it.each([31, 129, 64.5, Number.NaN, Infinity, -64, 0])(
    'refuses the prefix length %s, whatever the address',
    (prefix) => {
      for (const address of ['2001:db8::1', '192.0.2.1', 'unknown']) {
        expect(() => clientNetwork(address, prefix), address).toThrow(
          new RangeError('clientNetwork: ipv6Prefix must be an integer from 32 to 128'),
        );
      }
    },
  );

  it.each([32, 64, 128])('accepts the prefix length %s at both bounds and between', (prefix) => {
    expect(() => clientNetwork('2001:db8::1', prefix)).not.toThrow();
  });

  it('defaults to a /64', () => {
    expect(DEFAULT_IPV6_PREFIX).toBe(64);
  });
});

describe('assertIpv6Prefix', () => {
  it('returns a valid length and names its caller in the refusal', () => {
    expect(assertIpv6Prefix(48, 'caller')).toBe(48);
    for (const prefix of [31, 129, 64.5, Number.NaN]) {
      expect(() => assertIpv6Prefix(prefix, 'caller')).toThrow(
        new RangeError('caller: ipv6Prefix must be an integer from 32 to 128'),
      );
    }
    expect(() => assertIpv6Prefix('64' as unknown as number, 'caller')).toThrow(RangeError);
  });
});
