/**
 * The one dependency-free `Accept` parser.
 *
 * The tables below are the spec: a q-value, a specificity, a malformed entry,
 * a `q=0` refusal and a tie each get a row, so a parser change that moves one
 * behaviour cannot quietly move another.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { HandlerResult, IRequestContext, IResponse, RouteHandler } from '../../src/index.ts';
import {
  acceptsMediaType,
  appendVary,
  httpStatusHintOf,
  negotiateMediaType,
  parseAcceptHeader,
  respondByAccept,
} from '../../src/index.ts';

describe('negotiateMediaType', () => {
  it.each([
    [
      'absent header picks the first offered type',
      null,
      ['application/json', 'text/html'],
      'application/json',
    ],
    [
      'empty header picks the first offered type',
      '',
      ['application/json', 'text/html'],
      'application/json',
    ],
    ['exact type wins', 'text/html', ['application/json', 'text/html'], 'text/html'],
    [
      'higher q wins',
      'text/html;q=0.9, application/json;q=0.4',
      ['application/json', 'text/html'],
      'text/html',
    ],
    [
      'equal q keeps the first offered type',
      'text/html;q=0.5, application/json;q=0.5',
      ['application/json', 'text/html'],
      'application/json',
    ],
    [
      'q=0 refuses the type',
      'text/html;q=0, application/json;q=0.1',
      ['application/json', 'text/html'],
      'application/json',
    ],
    [
      'a wholly q=0 header refuses',
      'text/html;q=0, application/json;q=0',
      ['application/json', 'text/html'],
      undefined,
    ],
    ['type wildcard matches', 'text/*', ['application/json', 'text/html'], 'text/html'],
    [
      'any wildcard matches the first offered',
      '*/*',
      ['application/json', 'text/html'],
      'application/json',
    ],
    [
      'a more specific range beats a wildcard',
      'text/*;q=0.2, text/html;q=0.9',
      ['application/json', 'text/html'],
      'text/html',
    ],
    [
      'type wildcard does not match another type',
      'image/*',
      ['application/json', 'text/html'],
      undefined,
    ],
    ['governing default q is one', 'text/html', ['application/json', 'text/html'], 'text/html'],
    [
      'a charset parameter is ignored',
      'text/html; charset=utf-8',
      ['application/json', 'text/html'],
      'text/html',
    ],
    [
      'a quoted charset parameter is ignored',
      'text/html;charset="utf-8"',
      ['application/json', 'text/html'],
      'text/html',
    ],
    [
      'malformed entries are skipped',
      'garbage, text/html',
      ['application/json', 'text/html'],
      'text/html',
    ],
    [
      'a wholly malformed header behaves as absent',
      'not a media type',
      ['application/json', 'text/html'],
      'application/json',
    ],
    [
      'an invalid q skips its range',
      'text/html;q=2, application/json;q=0.5',
      ['text/html', 'application/json'],
      'application/json',
    ],
    [
      'a negative q skips its range',
      'text/html;q=-1, application/json;q=0.5',
      ['text/html', 'application/json'],
      'application/json',
    ],
    [
      'an empty q skips its range',
      'text/html;q=, application/json;q=0.5',
      ['text/html', 'application/json'],
      'application/json',
    ],
    [
      'a q without its leading 0 skips its range',
      'text/html;q=.5, application/json;q=0.5',
      ['text/html', 'application/json'],
      'application/json',
    ],
    [
      'a q with four decimals skips its range',
      'text/html;q=0.1234, application/json;q=0.5',
      ['text/html', 'application/json'],
      'application/json',
    ],
    [
      'a q above 1 with decimals skips its range',
      'text/html;q=1.5, application/json;q=0.5',
      ['text/html', 'application/json'],
      'application/json',
    ],
    [
      'a q with a trailing suffix skips its range',
      'text/html;q=0.5abc, application/json;q=0.5',
      ['text/html', 'application/json'],
      'application/json',
    ],
    [
      'a q of 1 with four zeros skips its range',
      'text/html;q=1.0000, application/json;q=0.5',
      ['text/html', 'application/json'],
      'application/json',
    ],
    [
      'a q in exponent form skips its range',
      'text/html;q=5e-1, application/json;q=0.5',
      ['text/html', 'application/json'],
      'application/json',
    ],
    [
      'a q at the grammar limit is kept',
      'text/html;q=0.001, image/png;q=1.000',
      ['application/json', 'text/html'],
      'text/html',
    ],
    [
      'a wholly invalid q behaves as absent',
      'text/html;q=2',
      ['application/json', 'text/html'],
      'application/json',
    ],
    [
      'an entry without a slash is skipped',
      'text',
      ['application/json', 'text/html'],
      'application/json',
    ],
    [
      'a type-less wildcard is skipped',
      '*/html, text/html',
      ['application/json', 'text/html'],
      'text/html',
    ],
    [
      'media types and ranges compare case-insensitively',
      'TEXT/HTML',
      ['application/json', 'text/html'],
      'text/html',
    ],
    [
      'a vendor type only matches itself',
      'application/vnd.api+json',
      ['application/json', 'text/html'],
      undefined,
    ],
    [
      'the first matching range of equal specificity decides',
      'text/html;q=0.3, text/html;q=0.7, application/json;q=0.5',
      ['application/json', 'text/html'],
      'application/json',
    ],
    [
      'a type-only offered value is never chosen',
      'anything',
      ['invalid', 'text/html'],
      'text/html',
    ],
  ])('%s', (_name, accept, types, expected) => {
    expect(negotiateMediaType(accept, types)).toBe(expected);
  });

  it('returns the offered spelling, not the header spelling', () => {
    expect(negotiateMediaType('APPLICATION/JSON', ['Application/Json'])).toBe('Application/Json');
  });
});

describe('parseAcceptHeader', () => {
  it('returns no ranges for a missing or empty header', () => {
    expect(parseAcceptHeader(null)).toEqual([]);
    expect(parseAcceptHeader(undefined)).toEqual([]);
    expect(parseAcceptHeader('')).toEqual([]);
  });

  it('collects other parameters with lowercased names and unquoted values', () => {
    expect(parseAcceptHeader('text/html;CharSet="utf-8"; level=1')).toEqual([
      { type: 'text', subtype: 'html', q: 1, order: 0, params: { charset: 'utf-8', level: '1' } },
    ]);
  });

  it('never includes q among the parameters', () => {
    expect(parseAcceptHeader('text/html;q=0.5')[0]?.params).toEqual({});
  });

  it('drops accept-extensions after q', () => {
    // RFC 9110 §12.5.1: what follows q is an accept-extension, not a
    // media-type parameter.
    expect(parseAcceptHeader('text/html;q=0.5;level=1')[0]?.params).toEqual({});
    expect(parseAcceptHeader('text/html;level=1;q=0.5;other=2')[0]?.params).toEqual({
      level: '1',
    });
  });

  it('gives parameters a null prototype, so a name like constructor is a miss', () => {
    const params = parseAcceptHeader('text/html;charset=utf-8')[0]?.params;
    expect(Object.getPrototypeOf(params)).toBeNull();
    expect(params?.['constructor']).toBeUndefined();
  });

  it('skips a range whose q is invalid but keeps its neighbours', () => {
    const ranges = parseAcceptHeader('a/b;q=x, c/d');
    expect(ranges).toHaveLength(1);
    expect(ranges[0]).toMatchObject({ type: 'c', subtype: 'd', q: 1 });
  });

  it('skips entries without a slash and type-less wildcards', () => {
    expect(parseAcceptHeader('garbage, */html, ok/fine')).toEqual([
      { type: 'ok', subtype: 'fine', q: 1, order: 0, params: {} },
    ]);
  });
});

describe('acceptsMediaType', () => {
  it.each([
    ['a missing header accepts anything', null, 'text/html', false, true],
    ['any wildcard accepts', '*/*', 'text/html', false, true],
    ['a type wildcard accepts', 'text/*', 'text/html', false, true],
    ['another type does not accept', 'application/json', 'text/html', false, false],
    ['q=0 does not accept', 'text/html;q=0', 'text/html', false, false],
    ['a wholly q=0 wildcard does not accept', '*/*;q=0', 'text/html', false, false],
    ['explicit mode rejects a wildcard', '*/*', 'text/html', true, false],
    ['explicit mode rejects a type wildcard', 'text/*', 'text/html', true, false],
    ['explicit mode accepts the named type', 'text/html;q=0.1', 'text/html', true, true],
    ['explicit mode treats an absent header as no', null, 'text/html', true, false],
  ])('%s', (_name, accept, type, explicit, expected) => {
    expect(acceptsMediaType(accept, type, explicit ? { explicit: true } : {})).toBe(expected);
  });

  it('returns false for a malformed offered type', () => {
    expect(acceptsMediaType('*/*', 'text')).toBe(false);
  });
});

/** A response double recording headers on a real `Headers` the helper reads. */
function fakeResponse(): {
  response: IResponse;
  headers: Headers;
} {
  const headers = new Headers();
  const response = {
    header(name: string, value: string): IResponse {
      headers.set(name, value);
      return response;
    },
    json(): HandlerResult {
      return {} as HandlerResult;
    },
    text(): HandlerResult {
      return {} as HandlerResult;
    },
    snapshot() {
      return { streaming: false, status: 200, headers, body: null };
    },
  } as unknown as IResponse;
  return { response, headers };
}

/** A context double carrying only the headers and response the helper reads. */
function fakeContext(accept: string | null): {
  ctx: IRequestContext;
  headers: Headers;
} {
  const { response, headers } = fakeResponse();
  const ctx = {
    request: { headers: new Headers(accept === null ? {} : { accept }) },
    response,
  } as unknown as IRequestContext;
  return { ctx, headers };
}

describe('appendVary', () => {
  it('sets the name on an empty Vary', () => {
    const { ctx, headers } = fakeContext('*/*');
    appendVary(ctx.response, 'Accept');
    expect(headers.get('vary')).toBe('Accept');
  });

  it('appends to an existing Vary', () => {
    const { ctx, headers } = fakeContext('*/*');
    (ctx.response as IResponse).header('Vary', 'Origin');
    appendVary(ctx.response, 'Accept-Language');
    expect(headers.get('vary')).toBe('Origin, Accept-Language');
  });

  it('keeps one entry when the name is already present in another case', () => {
    const { ctx, headers } = fakeContext('*/*');
    (ctx.response as IResponse).header('Vary', 'accept');
    appendVary(ctx.response, 'Accept');
    expect(headers.get('vary')).toBe('accept');
  });

  it('leaves an existing Vary: * alone', () => {
    const { ctx, headers } = fakeContext('*/*');
    (ctx.response as IResponse).header('Vary', '*');
    appendVary(ctx.response, 'Accept');
    expect(headers.get('vary')).toBe('*');
  });

  it('does not call an Express-style vary(field) method', () => {
    const { ctx, headers } = fakeContext('*/*');
    const calls: unknown[] = [];
    const response = ctx.response as IResponse & { vary?: (field?: string) => void };
    response.vary = (field?: string) => {
      calls.push(field);
    };
    appendVary(response, 'Accept');
    // The one Vary read is the response snapshot; a foreign `vary` method is
    // never invoked with a meaningless argument.
    expect(calls).toEqual([]);
    expect(headers.get('vary')).toBe('Accept');
  });
});

describe('respondByAccept', () => {
  it('sets Vary: Accept and runs the negotiated handler', () => {
    const { ctx, headers } = fakeContext('text/html');
    const calls: string[] = [];
    const handlers: Record<string, RouteHandler> = {
      'application/json': () => {
        calls.push('json');
        return {} as HandlerResult;
      },
      'text/html': () => {
        calls.push('html');
        return {} as HandlerResult;
      },
    };
    respondByAccept(ctx, handlers);
    expect(calls).toEqual(['html']);
    expect(headers.get('vary')).toBe('Accept');
  });

  it('keeps an existing Vary and appends Accept once', () => {
    const { ctx, headers } = fakeContext('application/json');
    (ctx.response as IResponse).header('Vary', 'Origin');
    respondByAccept(ctx, {
      'application/json': () => ({}) as HandlerResult,
    });
    expect(headers.get('vary')).toBe('Origin, Accept');
    respondByAccept(ctx, {
      'application/json': () => ({}) as HandlerResult,
    });
    expect(headers.get('vary')).toBe('Origin, Accept');
  });

  it('runs the first offered handler when nothing is acceptable by default', () => {
    const { ctx } = fakeContext('image/png');
    const calls: string[] = [];
    respondByAccept(ctx, {
      'application/json': () => {
        calls.push('json');
        return {} as HandlerResult;
      },
      'text/html': () => {
        calls.push('html');
        return {} as HandlerResult;
      },
    });
    expect(calls).toEqual(['json']);
  });

  it('refuses with a 406 status hint listing only the offered types', () => {
    const { ctx, headers } = fakeContext('image/png');
    let caught: unknown;
    try {
      respondByAccept(
        ctx,
        {
          'application/json': () => ({}) as HandlerResult,
          'text/html': () => ({}) as HandlerResult,
        },
        { onUnacceptable: 'refuse' },
      );
    } catch (error) {
      caught = error;
    }
    const hint = httpStatusHintOf(caught);
    expect(hint).toMatchObject({
      status: 406,
      title: 'Not Acceptable',
      problem: {
        title: 'Not Acceptable',
        extensions: { offered: ['application/json', 'text/html'] },
      },
    });
    expect(hint?.detail).not.toContain('image/png');
    expect(headers.get('vary')).toBe('Accept');
  });

  it('rejects an empty handler map', () => {
    const { ctx } = fakeContext('*/*');
    expect(() => respondByAccept(ctx, {})).toThrow('at least one offered media type');
  });
});

it('requires explicit to be a boolean', () => {
  expect(() =>
    acceptsMediaType('*/*', 'text/html', { explicit: 'false' as unknown as boolean }),
  ).toThrow(/'explicit'.*boolean/);
});

it('refuses an unknown onUnacceptable word even when the offered type matches', () => {
  const { ctx } = fakeContext('text/html');
  expect(() =>
    respondByAccept(
      ctx,
      { 'text/html': () => ({}) as HandlerResult },
      { onUnacceptable: 'other' as 'first' },
    ),
  ).toThrow(/'onUnacceptable'.*first.*refuse/);
});

it('requires the offered media types to be a list', () => {
  expect(() =>
    negotiateMediaType('text/html', 'text/html' as unknown as readonly string[]),
  ).toThrow(/'offered'.*list/);
});
