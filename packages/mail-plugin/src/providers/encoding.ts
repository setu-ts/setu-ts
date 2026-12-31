/** Portable encodings the providers share. @module */

/**
 * Encodes bytes as base64 without a runtime-specific byte buffer.
 * @param bytes - In-memory attachment content
 * @returns Base64 text
 * @since 0.13.0
 */
export function toBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let start = 0; start < bytes.length; start += 32 * 1024)
    chunks.push(String.fromCharCode(...bytes.subarray(start, start + 32 * 1024)));
  return btoa(chunks.join(''));
}

/** Matches text outside printable ASCII, which a mail header cannot carry as it is. */
const NOT_ASCII = /[^\x20-\x7e]/;

/** UTF-8 bytes per encoded word: its base64 form stays within the 75 characters RFC 2047 allows. */
const ENCODED_WORD_BYTES = 45;

/**
 * Writes one mail address in ASCII: the display name as RFC 2047 encoded words, the domain in its
 * Punycode form. The text before the `@` stays as written. An ASCII address and text that is not a
 * single address are returned unchanged, for the provider to judge.
 * @param address - `user@host` or `Name <user@host>`
 * @returns The address to send
 */
export function toAsciiAddress(address: string): string {
  if (!NOT_ASCII.test(address)) return address;
  const named = /^("(?:[^"\\]|\\.)*"\s*|[^<>]*)<([^<>]*)>\s*$/s.exec(address);
  if (named === null) return /[<>,]/.test(address) ? address : asciiDomain(address);
  const name = named[1].trim();
  // An address before a comma is another recipient, not part of a name.
  if (!name.startsWith('"') && /@.*,/s.test(name)) return address;
  const plain = /^"(.*)"$/s.exec(name)?.[1].replace(/\\(.)/gs, '$1') ?? name;
  return `${NOT_ASCII.test(plain) ? encodeWords(plain) : name} <${asciiDomain(named[2])}>`.trimStart();
}

/** Converts the domain of `user@host` to Punycode, as a URL's host is. */
function asciiDomain(address: string): string {
  const at = address.lastIndexOf('@') + 1;
  const domain = address.slice(at).trim();
  if (at === 0 || !NOT_ASCII.test(domain) || /[\s/?#:\\%[\]]/.test(domain)) return address;
  try {
    return address.slice(0, at) + new URL(`http://${domain}`).hostname;
  } catch {
    return address;
  }
}

/** Encodes text as RFC 2047 words, never splitting a character. */
function encodeWords(text: string): string {
  const encoder = new TextEncoder();
  const words: string[] = [];
  let part = '';
  for (const character of text) {
    if (encoder.encode(part + character).length > ENCODED_WORD_BYTES) {
      words.push(part);
      part = '';
    }
    part += character;
  }
  return [...words, part].map((word) => `=?UTF-8?B?${toBase64(encoder.encode(word))}?=`).join(' ');
}
