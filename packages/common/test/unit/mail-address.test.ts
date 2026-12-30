/**
 * Table tests for `parseMailAddress` — the one-address grammar every sender
 * and recipient value must hold. The ideographic full stop and full-width
 * comma cases moved here from the notification email channel's sender table,
 * which the parser was extracted from.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest';
import { parseMailAddress } from '../../src/services/mail.ts';

/** The address a value must parse into, and the name when one is given. */
const parsed = (address: string, name?: string): { address: string; name?: string } =>
  name === undefined ? { address } : { address, name };

describe('parseMailAddress — accepted', () => {
  it.each([
    // Plain.
    ['a@example.com', parsed('a@example.com')],
    [' a@example.com ', parsed('a@example.com')],
    ['first.last+orders@mail.example.co.uk', parsed('first.last+orders@mail.example.co.uk')],
    ["o'brien_1=x@example.com", parsed("o'brien_1=x@example.com")],
    ['ordrer@blåbær.example', parsed('ordrer@blåbær.example')],
    ['a@xn--fiqs8s.example', parsed('a@xn--fiqs8s.example')],
    // Angle brackets alone.
    ['<a@example.com>', parsed('a@example.com')],
    [' <a@example.com> ', parsed('a@example.com')],
    // A plain display name.
    ['Name <a@b.test>', parsed('a@b.test', 'Name')],
    ['Shop <shop@example.com>', parsed('shop@example.com', 'Shop')],
    ['  Shop  <shop@example.com>', parsed('shop@example.com', 'Shop')],
    // A quoted name, kept verbatim — a comma included.
    ['"Last, First" <a@b.test>', parsed('a@b.test', 'Last, First')],
    ['"Doe, Jane"<jane@example.com>', parsed('jane@example.com', 'Doe, Jane')],
    // A quoted name loses its quotes and its backslash escapes.
    [String.raw`"a \"q\" b" <a@b.test>`, parsed('a@b.test', 'a "q" b')],
    [String.raw`"back \\ slash" <a@b.test>`, parsed('a@b.test', 'back \\ slash')],
    // A non-Latin name.
    ['山田 太郎 <taro@example.com>', parsed('taro@example.com', '山田 太郎')],
    ['用户@例え.example', parsed('用户@例え.example')],
    // A domain whose ideographic full stop the mail library reads as a dot.
    ['a@例え\u3002example', parsed('a@例え\u3002example')],
    // An empty name is left out.
    ['<a@example.com>', parsed('a@example.com')],
    ['"" <a@example.com>', parsed('a@example.com')],
    // The longest address SMTP carries.
    [`${'a'.repeat(247)}@x.test`, parsed(`${'a'.repeat(247)}@x.test`)],
  ])('parses %j', (value, expected) => {
    expect(parseMailAddress(value)).toEqual(expected);
  });

  it('parses a value that is not a string as undefined', () => {
    for (const value of [undefined, null, 1, {}, ['a@example.com'], Symbol('a')]) {
      // A JavaScript caller can pass anything; only text is read.
      expect(parseMailAddress(value as unknown as string)).toBeUndefined();
    }
  });
});

describe('parseMailAddress — refused', () => {
  it.each([
    // Two addresses in one value, in every separator the mailers read.
    'a@x.test, b@x.test',
    'a@x.test; b@x.test',
    'a@x.test b@x.test',
    'A <a@x.test>, B <b@x.test>',
    'a@x.test\uff0cb.test',
    // Group syntax.
    'team: a@x.test, b@x.test;',
    'A <a@x.test> <b@x.test>',
    'a@x.test <b@x.test>',
    '<a@x.test> b@x.test',
    'A <a@x.test, b@x.test>',
    // Control characters, alone and forging a header.
    'a@x.test\nBcc: e@x.test',
    'a@x.test\rBcc: e@x.test',
    'a@x.test\r\nBcc: e@x.test',
    'a@x.test\u0000Bcc: e@x.test',
    '\na@x.test',
    'a@x.test\u2028Bcc: e@x.test',
    'a@x.test\u2029Bcc: e@x.test',
    'a@x.test\u2028',
    // A line break inside a quoted name.
    '"Jane\nBcc: e@x.test" <jane@x.test>',
    'Jane\u0000 <jane@x.test>',
    // No address, two @, or a name alone.
    '',
    '  ',
    'example.com',
    'a@@x.test',
    'a@x.test\uff20b.test',
    'a\uff20x.test',
    'Doe, Jane <jane@x.test>',
    'Shop (EU) <a@x.test>',
    '"Jane <jane@x.test>',
    'Jane" <jane@x.test>',
    'Jane <jane@x.test',
    // Label grammar.
    '.a@x.test',
    'a.@x.test',
    'a..b@x.test',
    'a@x..test',
    'a@x.test.',
    '@example.com',
    'a@',
    'Shop <.a@x.test>',
    // Invisible and formatting characters.
    'a@x\u200b.test',
    'a\u202e@x.test',
    'a@x\ufe0f.test',
    'a@x.test\uff1bb.test',
    'a@x.test\uff08b.test',
    // A domain the compatibility form reads as two labels or addresses.
    'a@x.test\u3002',
    'a@\uff61x.test',
    // One character past the longest address SMTP carries.
    `${'a'.repeat(248)}@x.test`,
    `<${'a'.repeat(248)}@x.test>`,
  ])('refuses %j', (value) => {
    expect(parseMailAddress(value)).toBeUndefined();
  });

  it('checks the length before normalizing, which takes quadratic time on combining marks', () => {
    const normalize = vi.spyOn(String.prototype, 'normalize');
    try {
      // One character past the longest address SMTP carries: refused before
      // any normalization runs.
      expect(parseMailAddress(`a${'\u0301\u0316'.repeat(200)}@x.test`)).toBeUndefined();
      expect(normalize).not.toHaveBeenCalled();
    } finally {
      normalize.mockRestore();
    }
  });
});
