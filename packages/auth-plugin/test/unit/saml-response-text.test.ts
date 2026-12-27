import { describe, expect, it } from 'vitest';
import { checkedResponseText } from '../../src/saml/response-text.ts';
import { encode } from '../fixtures/saml-idp.ts';

const RSA_SHA256 = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256';
const RSA_SHA1 = 'http://www.w3.org/2000/09/xmldsig#rsa-sha1';
const SHA256 = 'http://www.w3.org/2001/04/xmlenc#sha256';
const SHA1 = 'http://www.w3.org/2000/09/xmldsig#sha1';

/** `ok`, or the reason a document is refused. */
function verdict(xml: string): string {
  const result = checkedResponseText(encode(xml));
  return result.ok ? 'ok' : result.reason;
}

describe('checkedResponseText', () => {
  it.each([
    ['no signature at all', '<r/>'],
    ['a prefix and a self-closing tag', `<ds:SignatureMethod Algorithm="${RSA_SHA256}"/>`],
    ['an end tag', `<SignatureMethod Algorithm='${RSA_SHA256}' ></SignatureMethod>`],
    ['SHA-512', '<DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha512"/>'],
    [
      'RSA-PSS',
      '<SignatureMethod Algorithm="http://www.w3.org/2007/05/xmldsig-more#sha256-rsa-MGF1"/>',
    ],
    [
      'a namespace declaration on either side',
      `<d:DigestMethod xmlns:d="urn:x" Algorithm="${SHA256}" xmlns='urn:y'>\n</d:DigestMethod>`,
    ],
  ])('accepts %s', (_label, xml) => {
    expect(verdict(xml)).toBe('ok');
  });

  it.each([
    ['an RSA with SHA-1 signature', `<ds:SignatureMethod Algorithm="${RSA_SHA1}"/>`],
    ['a SHA-1 digest', `<ds:DigestMethod Algorithm="${SHA1}"/>`],
    ['HMAC', '<SignatureMethod Algorithm="http://www.w3.org/2000/09/xmldsig#hmac-sha1"/>'],
    ['no algorithm', '<SignatureMethod/>'],
    ['an unquoted value', `<SignatureMethod Algorithm=${RSA_SHA256}/>`],
    ['an escaped value', '<SignatureMethod Algorithm="&#104;ttp://x"/>'],
    ['two algorithms', `<SignatureMethod Algorithm="${RSA_SHA256}" Algorithm="${RSA_SHA1}"/>`],
    ['another attribute', `<SignatureMethod Id="a" Algorithm="${RSA_SHA256}"/>`],
    ['content', `<SignatureMethod Algorithm="${RSA_SHA256}">x</SignatureMethod>`],
    ['an odd prefix', `<\u00e9:SignatureMethod Algorithm="${RSA_SHA256}"/>`],
    ['a longer name', `<SignatureMethodX Algorithm="${RSA_SHA256}"/>`],
    ['a comment before the attribute', `<SignatureMethod <!-- --> Algorithm="${RSA_SHA256}"/>`],
    ['an unfinished tag', `<SignatureMethod Algorithm="${RSA_SHA256}"`],
    [
      'one good and one bad digest',
      `<DigestMethod Algorithm="${SHA256}"/><DigestMethod Algorithm="${SHA1}"/>`,
    ],
  ])('refuses %s', (_label, xml) => {
    expect(verdict(`<r>${xml}</r>`)).toBe('algorithm-refused');
  });

  it.each(['<!DOCTYPE r><r/>', '<!doctype r><r/>'])('refuses %s', (xml) => {
    expect(verdict(xml)).toBe('doctype');
  });

  it('refuses text that is not base64 of UTF-8', () => {
    for (const encoded of ['!!!', 'abc%', btoa('\xff\xfe<\0r\0/\0>\0')]) {
      expect(checkedResponseText(encoded)).toEqual({ ok: false, reason: 'unreadable-text' });
    }
  });

  it('hands on exactly the bytes it checked, also from base64 over several lines', () => {
    const encoded = encode('<r>\u00e9\u20ac</r>');
    const wrapped = encoded.replace(/.{4}/g, '$&\r\n');
    expect(checkedResponseText(wrapped)).toEqual({ ok: true, encoded });
  });

  it('stays fast on a large hostile document', () => {
    const xml = `<SignatureMethod${' xmlns:a="b"'.repeat(20_000)} Algorithm="x"/>`.repeat(3);
    const started = performance.now();
    expect(verdict(xml)).toBe('algorithm-refused');
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
