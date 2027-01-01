/** Tests for the address attributes of a request span. */
import { describe, expect, it } from 'vitest';
import { createMaskRedactor, createRedactionService } from '@setu-ts/common';
import { urlAttributes } from '../../src/attributes/url-attributes.ts';

const PLAIN = {
  'url.scheme': 'https',
  'url.path': '/search',
  'server.address': 'example.test',
};

describe('urlAttributes', () => {
  it.each([
    ['a query and a fragment', 'https://example.test/search?email=a@b.test#details'],
    ['a user and password', 'https://operator:secret@example.test/search'],
    ['a default port', 'https://example.test:443/search'],
  ])('leaves out %s', (_label, url) => {
    expect(urlAttributes(url, 'omit', undefined)).toEqual(PLAIN);
  });

  it('carries a port, and an IPv6 address without brackets', () => {
    expect(urlAttributes('http://[::1]:3000/a', 'omit', undefined)).toEqual({
      'url.scheme': 'http',
      'url.path': '/a',
      'server.address': '::1',
      'server.port': 3000,
    });
  });

  it('redacts each classified query value and keeps the others, repeated ones too', () => {
    const service = createRedactionService({
      fields: { 'query.card': 'pci', 'query.token': 'secret' },
      redactors: { pci: createMaskRedactor() },
    });
    expect(
      urlAttributes(
        'https://example.test/search?card=12345678&page=2&page=3&token=one&token=two',
        'redact',
        service,
      ),
    ).toEqual({
      ...PLAIN,
      'url.query': 'card=****5678&page=2&page=3&token=%5BRedacted%5D&token=%5BRedacted%5D',
    });
    expect(urlAttributes('https://example.test/search', 'redact', service)).toEqual(PLAIN);
  });

  it('leaves the query out when there is no redaction service', () => {
    expect(
      urlAttributes('https://example.test/search?email=a@b.test', 'redact', undefined),
    ).toEqual(PLAIN);
  });

  it.each(['/search', '/search?email=a#x', '/search#x?y'])('keeps the path of %s', (url) => {
    expect(urlAttributes(url, 'omit', undefined)).toEqual({ 'url.path': '/search' });
  });
});
