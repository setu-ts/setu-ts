import { describe, expect, it } from 'vitest';

import type { CachedResponsePayload } from '../../src/interfaces/index.ts';
import { encodeBody, readIndex, readResponse } from '../../src/utils/cache-payload.ts';

const entry: CachedResponsePayload = {
  status: 200,
  headers: [['content-type', 'text/plain', 'set']],
  body: 'hello',
  vary: null,
  cacheControl: 'public',
  storedAt: 1_000,
  expiresAt: 2_000,
  age: 0,
};

describe('stored responses', () => {
  const everyByte = Uint8Array.from({ length: 20_000 }, (_, i) => i % 256);

  it.each<[string, Uint8Array | string | null]>([
    ['text', 'héllo – ✓'],
    ['empty text', ''],
    ['bytes', everyByte],
    ['no bytes', new Uint8Array(0)],
    ['no body', null],
  ])('%s comes back unchanged through JSON', (_, body) => {
    const stored: unknown = JSON.parse(JSON.stringify({ ...entry, ...encodeBody(body) }));
    expect(readResponse(stored, 1_500)?.body).toEqual(body);
  });

  it('ends at its time, whatever the store does', () => {
    expect(readResponse(entry, 1_999)).toBeDefined();
    expect(readResponse(entry, 2_000)).toBeUndefined();
  });

  it.each<[string, unknown]>([
    ['nothing', null],
    ['text', 'GET:/page'],
    ['a list', []],
    ['an entry of an older release', { status: 200, headers: [['a', 'b']], body: 'x' }],
    ['a pair instead of a header', { ...entry, headers: [['content-type', 'text/plain']] }],
    ['an unknown header mode', { ...entry, headers: [['a', 'b', 'append']] }],
    ['a header that cannot be sent', { ...entry, headers: [['a b', 'c', 'set']] }],
    ['a header value that cannot be sent', { ...entry, headers: [['a', 'b\r\nc: d', 'set']] }],
    ['no headers', { ...entry, headers: undefined }],
    ['a status outside the range', { ...entry, status: 99 }],
    ['a text status', { ...entry, status: '200' }],
    ['an object body', { ...entry, body: {} }],
    ['an unknown encoding', { ...entry, bodyEncoding: 'gzip' }],
    ['damaged base64', { ...entry, body: '%%%', bodyEncoding: 'base64' }],
    ['no end', { ...entry, expiresAt: undefined }],
    ['an end that is no number', { ...entry, expiresAt: '2000' }],
    ['a vary that is no text', { ...entry, vary: 1 }],
    ['no cache-control field', { ...entry, cacheControl: undefined }],
  ])('%s is a miss', (_, stored) => {
    expect(readResponse(stored, 1_500)).toBeUndefined();
  });
});

describe('variant indexes', () => {
  const index = { variants: 1, names: ['accept'], generation: 'g', expiresAt: 5 };

  it('are read back', () => {
    expect(readIndex(index)).toEqual(index);
  });

  it.each<[string, unknown]>([
    ['nothing', null],
    ['a stored response', entry],
    ['no names', { ...index, names: [] }],
    ['names that are no list', { ...index, names: 'accept' }],
    ['a name no request can have', { ...index, names: ['a b'] }],
    ['no generation', { ...index, generation: undefined }],
    ['no end', { ...index, expiresAt: null }],
    ['another format', { ...index, variants: 2 }],
  ])('%s is none', (_, stored) => {
    expect(readIndex(stored)).toBeUndefined();
  });
});
