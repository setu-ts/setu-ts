/**
 * The address policy of the guarded fetch (plan M151 D3): one data table,
 * the same rows the plan probed on `ipaddr.js` plus the OWASP minimum deny
 * set. The set lives HERE, in the table — prose never carries it.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { addressRangeOf, isPublicAddress } from '../../src/adapters/shared/address-policy.ts';

/** One row: the literal, whether the guard may reach it, and the range it sits in. */
interface AddressRow {
  readonly literal: string;
  readonly public: boolean;
  readonly range: string;
}

/** The refused rows: every probe-4 case and the OWASP minimum deny set. */
const REFUSED: readonly AddressRow[] = [
  { literal: '127.0.0.1', public: false, range: 'loopback' },
  { literal: '10.0.0.1', public: false, range: 'private' },
  { literal: '172.16.0.1', public: false, range: 'private' },
  { literal: '192.168.1.1', public: false, range: 'private' },
  { literal: '169.254.169.254', public: false, range: 'linkLocal' },
  { literal: '0.0.0.0', public: false, range: 'unspecified' },
  { literal: '100.64.0.1', public: false, range: 'carrierGradeNat' },
  { literal: '192.0.0.1', public: false, range: 'reserved' },
  { literal: '198.18.0.1', public: false, range: 'reserved' },
  { literal: '224.0.0.1', public: false, range: 'multicast' },
  { literal: '255.255.255.255', public: false, range: 'broadcast' },
  { literal: '::1', public: false, range: 'loopback' },
  { literal: '::', public: false, range: 'unspecified' },
  { literal: '::ffff:7f00:1', public: false, range: 'loopback' },
  { literal: '::ffff:127.0.0.1', public: false, range: 'loopback' },
  { literal: '::7f00:1', public: false, range: 'reserved' },
  { literal: '64:ff9b::7f00:1', public: false, range: 'rfc6052' },
  { literal: '64:ff9b:1::a00:1', public: false, range: 'rfc6052' },
  { literal: 'fd00:ec2::254', public: false, range: 'uniqueLocal' },
  { literal: 'fc00::1', public: false, range: 'uniqueLocal' },
  { literal: 'fe80::1', public: false, range: 'linkLocal' },
  { literal: 'ff02::1', public: false, range: 'multicast' },
  { literal: '2001:db8::1', public: false, range: 'reserved' },
  { literal: '2002:7f00:1::1', public: false, range: '6to4' },
  { literal: '2001::1', public: false, range: 'teredo' },
  { literal: 'not-an-ip', public: false, range: 'unparseable' },
];

/** The allowed rows: public unicast controls, mapped to IPv4 where applicable. */
const ALLOWED: readonly AddressRow[] = [
  { literal: '8.8.8.8', public: true, range: 'unicast' },
  { literal: '93.184.215.14', public: true, range: 'unicast' },
  { literal: '::ffff:8.8.8.8', public: true, range: 'unicast' },
  { literal: '2606:4700::1111', public: true, range: 'unicast' },
  { literal: '2001:4860:4860::8888', public: true, range: 'unicast' },
];

describe('address policy', () => {
  it.each(REFUSED.concat(ALLOWED))(
    'classifies $literal (public: $public, range: $range)',
    (row) => {
      expect(isPublicAddress(row.literal)).toBe(row.public);
      expect(addressRangeOf(row.literal)).toBe(row.range);
    },
  );

  it('answers the two questions from one classification, so they cannot disagree', () => {
    for (const row of REFUSED.concat(ALLOWED)) {
      expect(addressRangeOf(row.literal) === 'unicast').toBe(isPublicAddress(row.literal));
    }
  });
});
