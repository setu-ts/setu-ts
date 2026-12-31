/**
 * Tests for {@linkcode parseFormBody} — the ONE parse every
 * `IRequest.formData?()` producer shares (M94b).
 *
 * Each semantic row of plan §1.1 is asserted through the same fixtures the
 * web-`FormData` behaviour was measured against, so the promoted parser and
 * the accessor provably adopt the web standard's answers.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { parseFormBody } from '../../src/form/form-body.ts';
import { UnsupportedFormEncodingError } from '../../src/errors/unsupported-form-encoding.ts';
import { httpStatusHintOf } from '../../src/errors/status-hint.ts';

/** One part of a multipart fixture; `filename` present (even `''`) is emitted. */
interface FixturePart {
  readonly name: string;
  readonly filename?: string;
  readonly mime?: string;
  readonly data: string;
}

/** Builds a multipart body with the given parts, exactly as a browser would. */
function multipartBody(parts: readonly FixturePart[], boundary: string): Uint8Array {
  const out: string[] = [];
  for (const part of parts) {
    out.push(`--${boundary}\r\n`);
    out.push(
      part.filename === undefined
        ? `Content-Disposition: form-data; name="${part.name}"\r\n`
        : `Content-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\n`,
    );
    if (part.mime !== undefined) out.push(`Content-Type: ${part.mime}\r\n`);
    out.push(`\r\n`);
    out.push(part.data);
    out.push(`\r\n`);
  }
  out.push(`--${boundary}--\r\n`);
  return new TextEncoder().encode(out.join(''));
}

function parseMultipartFixture(parts: readonly FixturePart[], boundary = 'fb94') {
  return parseFormBody(multipartBody(parts, boundary), `multipart/form-data; boundary=${boundary}`);
}

/** Asserts the `415`-branded refusal for one refusable content-type. */
function expectUnsupported(body: Uint8Array, contentType: string | null): void {
  let thrown: unknown;
  try {
    parseFormBody(body, contentType);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(UnsupportedFormEncodingError);
  expect((thrown as Error).name).toBe('UnsupportedFormEncodingError');
  const hint = httpStatusHintOf(thrown);
  expect(hint?.status).toBe(415);
  expect(hint?.title).toBe('Unsupported Media Type');
}

describe('parseFormBody — the web-standard semantic rows (plan §1.1)', () => {
  it('a part declaring a filename is a file', () => {
    const form = parseMultipartFixture([
      { name: 'avatar', filename: 'a.txt', mime: 'text/plain', data: 'JPEGDATA' },
    ]);
    const value = form.get('avatar');
    expect(typeof value).not.toBe('string');
    expect(value).toEqual({
      filename: 'a.txt',
      mimeType: 'text/plain',
      data: new TextEncoder().encode('JPEGDATA'),
    });
  });

  it('a part with NO filename is a string, whatever its Content-Type said', () => {
    const form = parseMultipartFixture([{ name: 'field', mime: 'text/plain', data: 'x' }]);
    expect(form.get('field')).toBe('x');
  });

  it('an empty filename is STILL a file (the empty file input)', () => {
    // The trap: a truthiness test on `filename` drops this case. The web
    // standard reports a nameless File for `filename=""`; so does the form.
    const form = parseMultipartFixture([
      { name: 'file', filename: '', mime: 'application/octet-stream', data: '' },
    ]);
    const value = form.get('file');
    expect(typeof value).not.toBe('string');
    expect(value).toEqual({
      filename: '',
      mimeType: 'application/octet-stream',
      data: new Uint8Array(0),
    });
  });

  it('repeated names come back in wire order through getAll; get returns the first', () => {
    const form = parseMultipartFixture([
      { name: 'tag', data: 'one' },
      { name: 'other', data: 'x' },
      { name: 'tag', data: 'two' },
    ]);
    expect(form.getAll('tag')).toEqual(['one', 'two']);
    expect(form.get('tag')).toBe('one');
    expect(form.get('other')).toBe('x');
  });

  it('entries() iterates every pair in wire order, files included', () => {
    const form = parseMultipartFixture([
      { name: 'a', data: '1' },
      { name: 'file', filename: 'b.bin', mime: 'application/octet-stream', data: 'zz' },
      { name: 'a', data: '2' },
    ]);
    expect(Array.from(form.entries())).toEqual([
      ['a', '1'],
      [
        'file',
        {
          filename: 'b.bin',
          mimeType: 'application/octet-stream',
          data: new TextEncoder().encode('zz'),
        },
      ],
      ['a', '2'],
    ]);
  });

  it('an empty multipart body yields an empty form', () => {
    const form = parseFormBody(
      new TextEncoder().encode('--fb94--\r\n'),
      'multipart/form-data; boundary=fb94',
    );
    expect(form.get('anything')).toBeUndefined();
    expect(form.getAll('anything')).toEqual([]);
    expect(Array.from(form.entries())).toEqual([]);
  });

  it('an UNPARSEABLE multipart body yields an EMPTY form, not a throw (documented limit)', () => {
    // §3.4: the promoted parser's released behaviour is kept — the accessor
    // changes where parsing happens, never what a parse yields.
    const form = parseFormBody(
      new TextEncoder().encode('this is not a multipart body'),
      'multipart/form-data; boundary=fb94',
    );
    expect(form.get('anything')).toBeUndefined();
    expect(form.getAll('anything')).toEqual([]);
    expect(Array.from(form.entries())).toEqual([]);
  });

  it('urlencoded equals the web answer, empty values included', () => {
    const form = parseFormBody(
      new TextEncoder().encode('a&b=&c=1'),
      'application/x-www-form-urlencoded',
    );
    expect(form.get('a')).toBe('');
    expect(form.get('b')).toBe('');
    expect(form.get('c')).toBe('1');
    expect(form.getAll('a')).toEqual(['']);
  });

  it('parses through a case-variant multipart content-type (review C2)', () => {
    const form = parseFormBody(
      multipartBody([{ name: 'file', filename: 'a.txt', mime: 'text/plain', data: 'v' }], 'FB'),
      'Multipart/Form-Data; Boundary=FB',
    );
    expect(form.getAll('file')).toEqual([
      { filename: 'a.txt', mimeType: 'text/plain', data: new TextEncoder().encode('v') },
    ]);
  });
});

describe('parseFormBody — the 415 refusal (§3.4)', () => {
  const body = new TextEncoder().encode('{"not":"a form"}');

  it('refuses a JSON body', () => {
    expectUnsupported(body, 'application/json');
  });

  it('refuses a missing content-type', () => {
    expectUnsupported(body, null);
  });

  it('refuses a multipart type carrying no boundary', () => {
    expectUnsupported(body, 'multipart/form-data');
  });
});

describe('parseFormBody — the R5 collision arithmetic (M95c §3.5)', () => {
  it('yields ONE "unknown" entry for a nameless part beside a legitimate "unknown" field', () => {
    const boundary = 'm95c-r5';
    const body = new TextEncoder().encode(
      `--${boundary}\r\n` +
        'Content-Disposition: form-data; name="unknown"\r\n\r\n' +
        'legit\r\n' +
        `--${boundary}\r\n` +
        'Content-Disposition: form-data\r\n\r\n' +
        'ORPHAN\r\n' +
        `--${boundary}--\r\n`,
    );

    const form = parseFormBody(body, `multipart/form-data; boundary=${boundary}`);

    // The removed `'unknown'` sentinel produced ["unknown=ORPHAN", "unknown=legit"]
    // here — a nameless part colliding with a REAL field, which is why the
    // sentinel is removed outright rather than made "unrepresentable". Dropped,
    // the count is one and the value is the sibling's.
    const entries = [...form.entries()];
    expect(entries.length).toBe(1);
    expect(entries[0][0]).toBe('unknown');
    expect(entries[0][1]).toBe('legit');
    expect(form.getAll('unknown')).toEqual(['legit']);
  });
});

describe('parseFormBody — urlencoded pairs', () => {
  const URLENCODED = 'application/x-www-form-urlencoded';
  const utf8 = new TextEncoder();

  /** Checks one body against the platform's own parser, through every accessor. */
  function expectPlatformResult(body: Uint8Array): void {
    const expected = new URLSearchParams(new TextDecoder().decode(body));
    const form = parseFormBody(body, URLENCODED);
    const label = `body ${body.join(' ')}`;
    expect([...form.entries()], label).toEqual([...expected]);
    for (const name of new Set(expected.keys())) {
      expect(form.get(name), label).toBe(expected.get(name));
      expect(form.getAll(name), label).toEqual(expected.getAll(name));
    }
  }

  it.each([
    '',
    '&',
    '?',
    '?&a',
    '?a',
    '&?a',
    '=',
    'a',
    'a&b',
    'a&b=1&c',
    'a=1&b&&c&',
    'a==b=&c',
    'a&a=1&a',
    '%&%5&%5f+&=',
    '\ufeffa&\ufeffb',
  ])('reads %j as URLSearchParams does', (body) => {
    expectPlatformResult(utf8.encode(body));
  });

  it('reads generated bodies as URLSearchParams does', () => {
    const parts = [
      ...['&', '&', '&', '=', '=', '?', '+', '%', '%5', '%5f', 'a', 'b', '%C3%A9', '%26', '%3D'],
      ...['\u00e9', '\ufeff', '\0', ';'],
    ].map((part) => [...utf8.encode(part)]);
    parts.push([0xc3], [0xa9], [0xef, 0xbb], [0xff]);
    let seed = 7;
    const next = (limit: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return (seed >> 8) % limit;
    };
    for (let run = 0; run < 4000; run++) {
      expectPlatformResult(
        Uint8Array.from(
          Array.from({ length: 1 + next(9) }, () => parts[next(parts.length)]!).flat(),
        ),
      );
    }
  });

  it('hands the platform parser an equals sign in every later pair', () => {
    const Original = globalThis.URLSearchParams;
    const parsed: unknown[] = [];
    globalThis.URLSearchParams = class extends Original {
      constructor(...args: ConstructorParameters<typeof Original>) {
        super(...args);
        parsed.push(args[0]);
      }
    };
    try {
      const pairs = 1000;
      const form = parseFormBody(utf8.encode('a&'.repeat(pairs)), URLENCODED);
      parseFormBody(utf8.encode('a=1&b=2'), URLENCODED);
      parseFormBody(utf8.encode('a&b&c=1&d&&e'), URLENCODED);
      expect(form.getAll('a')).toHaveLength(pairs);
      expect(parsed).toEqual([`a${'&a='.repeat(pairs - 1)}&`, 'a=1&b=2', 'a&b=&c=1&d=&&e=']);
    } finally {
      globalThis.URLSearchParams = Original;
    }
  });
});
