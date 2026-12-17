/**
 * `OutboundRequestRefusedError`: the one error the guarded fetch refuses an
 * outbound request with, per refusal reason (plan M151 §3.6).
 *
 * Imported from the barrel on purpose: a re-export is covered by being
 * loaded, so only a barrel import catches a dropped export (the M56 defect
 * class).
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { OutboundRequestRefusedError } from '../../src/index.ts';

/** The origin of a target URL — what the error is built from, never the path or query. */
function originOf(url: string): string {
  return new URL(url).origin;
}

describe('OutboundRequestRefusedError', () => {
  it('refuses a protocol, naming the rule', () => {
    const error = new OutboundRequestRefusedError('protocol', 'ftp://example.com');

    expect(error.name).toBe('OutboundRequestRefusedError');
    expect(error.reason).toBe('protocol');
    expect(error.origin).toBe('ftp://example.com');
    expect(error.message).toContain('refused');
    expect(error.message).toContain('http:');
    expect(error.message).toContain('https:');
    expect(error).toBeInstanceOf(Error);
  });

  it('refuses an address, naming the address and its range', () => {
    const error = new OutboundRequestRefusedError('address', 'http://127.1:8080', {
      address: '127.0.0.1',
      range: 'loopback',
    });

    expect(error.reason).toBe('address');
    expect(error.origin).toBe('http://127.1:8080');
    expect(error.address).toBe('127.0.0.1');
    expect(error.message).toContain('127.0.0.1');
    expect(error.message).toContain('loopback');
  });

  it('refuses an address without a range by naming the rule', () => {
    const error = new OutboundRequestRefusedError('address', 'http://10.0.0.1', {
      address: '10.0.0.1',
    });

    expect(error.address).toBe('10.0.0.1');
    expect(error.message).toContain('not a public address');
    expect(error.message).not.toContain("'undefined'");
  });

  it('refuses an address with no details by naming the rule', () => {
    const error = new OutboundRequestRefusedError('address', 'http://10.0.0.1');

    expect(error.message).toContain('not a public address');
    expect(error.address).toBeUndefined();
    expect(error.status).toBeUndefined();
  });

  it('refuses a redirect with the status', () => {
    const error = new OutboundRequestRefusedError('redirect', 'http://example.com', {
      status: 302,
    });

    expect(error.reason).toBe('redirect');
    expect(error.status).toBe(302);
    expect(error.message).toContain('302');
    expect(error.message).toContain('redirect');
  });

  it('refuses a redirect without a status by naming the rule', () => {
    const error = new OutboundRequestRefusedError('redirect', 'http://example.com');

    expect(error.message).toContain('redirect');
    expect(error.status).toBeUndefined();
    expect(error.address).toBeUndefined();
  });

  it('refuses an oversized response, naming the rule', () => {
    const error = new OutboundRequestRefusedError('response-too-large', 'https://example.com');

    expect(error.reason).toBe('response-too-large');
    expect(error.message).toContain('maximum response size');
    expect(error.address).toBeUndefined();
    expect(error.status).toBeUndefined();
  });

  it('refuses an oversized request, naming the rule', () => {
    const error = new OutboundRequestRefusedError('request-too-large', 'https://example.com');

    expect(error.reason).toBe('request-too-large');
    expect(error.message).toContain('the request body exceeded the maximum request size');
    expect(error.address).toBeUndefined();
    expect(error.status).toBeUndefined();
  });

  it('refuses credentials, naming the rule', () => {
    const error = new OutboundRequestRefusedError('credentials', 'https://hooks.example.com');

    expect(error.reason).toBe('credentials');
    expect(error.message).toContain('credentials');
    expect(error.address).toBeUndefined();
    expect(error.status).toBeUndefined();
  });

  it('carries the origin but never the path or query, which may hold tokens', () => {
    // The WHATWG parser canonicalises the alias host first; the guard builds
    // every error from the canonical origin, without path or query.
    const url = 'http://127.1:8080/secret?token=hunter2';
    const error = new OutboundRequestRefusedError('address', originOf(url), {
      address: '127.0.0.1',
      range: 'loopback',
    });

    expect(error.origin).toBe('http://127.0.0.1:8080');
    expect(error.message).not.toContain('/secret');
    expect(error.message).not.toContain('token=hunter2');
    expect(JSON.stringify({ error })).not.toContain('token=hunter2');
    expect(JSON.stringify({ error })).not.toContain('/secret');
  });

  it('is an Error with the stable name', () => {
    const error = new OutboundRequestRefusedError('protocol', 'http://example.com');

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('OutboundRequestRefusedError');
    expect(error.cause).toBeUndefined();
  });
});
