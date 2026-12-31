/**
 * A differential test against the REAL nodemailer: for every accepted shape
 * of `parseMailAddress` (the table lives in
 * `packages/common/test/unit/mail-address.test.ts`), a message built for a
 * list of three such values has exactly those three envelope recipients —
 * the parsed addresses, not the text around them — so the parser and the
 * mail library the SMTP provider ships with cannot disagree about what one
 * address is.
 *
 * @module
 */
import { createTransport } from 'nodemailer';
import { describe, expect, it } from 'vitest';
import { parseMailAddress } from '@setu-ts/common';

/** One accepted value shape, rebuilt over a fresh address. */
const SHAPES: readonly { readonly label: string; readonly value: (address: string) => string }[] = [
  { label: 'plain', value: (address) => address },
  { label: 'plain display name', value: (address) => `Tester <${address}>` },
  { label: 'quoted name with a comma', value: (address) => `"Last, First" <${address}>` },
  {
    label: 'quoted name with escapes',
    value: (address) => String.raw`"a \"q\" b" <${address}>`,
  },
  { label: 'surrounding spaces', value: (address) => `  ${address}  ` },
  { label: 'angle brackets alone', value: (address) => `<${address}>` },
  { label: 'non-Latin display name', value: (address) => `山田 太郎 <${address}>` },
  {
    label: 'non-Latin address',
    value: (address) => {
      const [local = '', domain = ''] = address.split('@');
      return `用户.${local}@${domain}`;
    },
  },
];

const RECIPIENTS = ['one@x.test', 'two@x.test', 'three@x.test'] as const;

describe('parseMailAddress against the real nodemailer', () => {
  it.each(SHAPES)('three %s values give exactly those three envelope recipients', async (shape) => {
    const transport = createTransport({ jsonTransport: true });
    const values = RECIPIENTS.map((address) => shape.value(address));
    // The parser takes every value to one address, and the three stay apart.
    const parsed = values.map((value) => parseMailAddress(value)?.address);
    expect(parsed.every((address) => typeof address === 'string')).toBe(true);
    expect(new Set(parsed).size).toBe(RECIPIENTS.length);
    const info = await transport.sendMail({
      from: 'sender@x.test',
      to: values,
      subject: 'differential',
      text: 't',
    });
    expect(info.envelope.from).toBe('sender@x.test');
    // The envelope carries exactly what the parser read, and nothing else.
    expect(info.envelope.to).toEqual(parsed);
  });
});
