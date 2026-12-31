import { expect, it } from 'vitest';

it('M139c base64 encodes empty, one-to-three bytes and 100 KiB across slice boundaries', async () => {
  const { toBase64 } = await import('../../src/providers/encoding.ts');
  for (const [bytes, expected] of [
    [[], ''],
    [[102], 'Zg=='],
    [[102, 111], 'Zm8='],
    [[102, 111, 111], 'Zm9v'],
    [[0, 255, 128], 'AP+A'],
  ] as const)
    expect(toBase64(new Uint8Array(bytes))).toBe(expected);
  const bytes = Uint8Array.from({ length: 100 * 1024 }, (_, i) => i % 256);
  expect(toBase64(bytes)).toBe(
    btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join('')),
  );
  expect(Uint8Array.from(atob(toBase64(bytes)), (c) => c.charCodeAt(0))).toEqual(bytes);
});

it.each([
  ['Ada <ada@example.com>', 'Ada <ada@example.com>'],
  ['ada@bücher.example', 'ada@xn--bcher-kva.example'],
  ['Jörg <jorg@example.com>', '=?UTF-8?B?SsO2cmc=?= <jorg@example.com>'],
  ['"Jörg, X" <j@bücher.example>', '=?UTF-8?B?SsO2cmcsIFg=?= <j@xn--bcher-kva.example>'],
  ['"Jörg <Ops>" <j@b.example>', '=?UTF-8?B?SsO2cmcgPE9wcz4=?= <j@b.example>'],
  ['Ada <ada@bücher.example>', 'Ada <ada@xn--bcher-kva.example>'],
  ['<ada@bücher.example>', '<ada@xn--bcher-kva.example>'],
  // Left as they are, for the provider to judge.
  ['jörg@example.com', 'jörg@example.com'],
  ['bücher.example', 'bücher.example'],
  ['ada@bücher example', 'ada@bücher example'],
  ['ada@bü\u0000cher.example', 'ada@bü\u0000cher.example'],
  ['a@x.example, Jörg <j@b.example>', 'a@x.example, Jörg <j@b.example>'],
  ['Jörg <j@a.example>, Ada <a@a.example>', 'Jörg <j@a.example>, Ada <a@a.example>'],
])('writes the address %j as %j', async (address, expected) => {
  const { toAsciiAddress } = await import('../../src/providers/encoding.ts');
  expect(toAsciiAddress(address)).toBe(expected);
});

it('splits a long name into words of at most 75 characters without splitting a character', async () => {
  const { toAsciiAddress } = await import('../../src/providers/encoding.ts');
  const name = `${'é'.repeat(60)}${'😀'.repeat(20)}`;
  const words = toAsciiAddress(`${name} <a@example.com>`).split(' ').slice(0, -1);
  expect(words.length).toBeGreaterThan(1);
  const decoded = words.map((word) => {
    expect(word.length).toBeLessThanOrEqual(75);
    const base64 = /^=\?UTF-8\?B\?(.+)\?=$/.exec(word)?.[1] ?? '';
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  });
  expect(decoded.join('')).toBe(name);
});
