/**
 * Plan M149 D4/D5 — the SQS envelope carries the attempt timeout, and
 * refuses a malformed one.
 */
import { describe, expect, it } from 'vitest';

import { decodeSqsEnvelope, encodeSqsEnvelope } from '../../src/adapters/sqs-envelope.ts';

const job = { id: 'j1', name: 'build', data: { n: 1 }, maxAttempts: 3 };

describe('the SQS envelope timeoutMs (plan M149 D1)', () => {
  it('carries the timeout through encode and decode', () => {
    const body = encodeSqsEnvelope({ ...job, timeoutMs: 1500 });
    const decoded = decodeSqsEnvelope(body, 'build');
    expect(decoded.ok).toBe(true);
    if (decoded.ok) expect(decoded.envelope.timeoutMs).toBe(1500);
  });

  it('omits the member when no timeout was set', () => {
    const body = encodeSqsEnvelope({ ...job });
    expect(JSON.parse(body)).not.toHaveProperty('timeoutMs');
  });

  it('refuses a timeout that is not a whole number from 1 to 2147483647', () => {
    for (const timeoutMs of [0, -1, 1.5, Number.NaN, 2_147_483_648, null, '500']) {
      const decoded = decodeSqsEnvelope(JSON.stringify({ ...job, v: 1, timeoutMs }), 'build');
      expect(decoded).toEqual({ ok: false, reason: 'invalid envelope timeoutMs' });
    }
  });

  it('accepts an envelope without a timeout at all', () => {
    const decoded = decodeSqsEnvelope(JSON.stringify({ ...job, v: 1 }), 'build');
    expect(decoded.ok).toBe(true);
  });
});
