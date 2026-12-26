/**
 * Checks on the text of a SAML response before the library reads it. Internal.
 *
 * The library accepts any signature and digest algorithm it knows, SHA-1
 * included, and has no option for it. The response is decoded once here and
 * handed on re-encoded, so the library reads exactly the text that was checked.
 *
 * The check does not parse XML, so it cannot disagree with the library's parser:
 * every occurrence of the names `SignatureMethod` and `DigestMethod` must be part
 * of a tag spelled exactly as allowed, and anything else is refused.
 *
 * @module
 */

const SIGNATURES = [
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha512',
  'http://www.w3.org/2007/05/xmldsig-more#sha256-rsa-MGF1',
];
const DIGESTS = [
  'http://www.w3.org/2001/04/xmlenc#sha256',
  'http://www.w3.org/2001/04/xmlenc#sha512',
];

/** One allowed element: any prefix, namespace declarations, `Algorithm`, and no content. */
function element(name: string, algorithms: readonly string[]): string {
  const uri = `(?:${algorithms.map((text) => text.replace(/[.]/g, '\\.')).join('|')})`;
  const declarations = `(?:\\s+xmlns(?::[\\w.-]+)?=(?:"[^"<]*"|'[^'<]*'))*`;
  const tag = `(?:[\\w.-]+:)?${name}`;
  return (
    `<${tag}${declarations}\\s+Algorithm=(?:"${uri}"|'${uri}')${declarations}\\s*` +
    `(?:/>|>\\s*</${tag}\\s*>)`
  );
}

const ALLOWED = new RegExp(
  `${element('SignatureMethod', SIGNATURES)}|${element('DigestMethod', DIGESTS)}`,
  'g',
);
const NAMES = /SignatureMethod|DigestMethod/;

/** Why a response was refused before the library saw it. */
export type ResponseTextRefusal = 'unreadable-text' | 'doctype' | 'algorithm-refused';

/**
 * Decodes and checks a `SAMLResponse` form value.
 *
 * @param encoded - The submitted base64 text
 * @returns The same text, encoded again for the library, or why it is refused
 */
export function checkedResponseText(
  encoded: string,
):
  | { readonly ok: true; readonly encoded: string }
  | { readonly ok: false; readonly reason: ResponseTextRefusal } {
  let bytes: Uint8Array;
  let xml: string;
  try {
    // Identity providers may wrap base64 over several lines.
    bytes = Uint8Array.from(atob(encoded.replace(/\s/g, '')), (char) => char.charCodeAt(0));
    xml = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { ok: false, reason: 'unreadable-text' };
  }
  if (/<!DOCTYPE/i.test(xml)) return { ok: false, reason: 'doctype' };
  if (NAMES.test(xml.replace(ALLOWED, ''))) return { ok: false, reason: 'algorithm-refused' };
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return { ok: true, encoded: btoa(binary) };
}
