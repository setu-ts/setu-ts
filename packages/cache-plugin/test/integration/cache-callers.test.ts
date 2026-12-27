/**
 * Who is served whose stored response: every kind of caller against every other, one after the
 * other and at the same time. Each body names the request it was made for.
 *
 * @module
 */
import { markAccessDecided } from '@setu-ts/common';
import type { IPluginContext, IRequestContext } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { cacheMiddleware, CachePlugin } from '../../src/index.ts';

type Class = 'none' | 'cookies' | 'credentialed';

/** A kind of caller, and what the cache can know about it at the lookup and after the handler. */
interface Caller {
  readonly headers: Record<string, string>;
  readonly lookup: Class;
  readonly after: Class;
}

const same = (headers: Record<string, string>, kind: Class): Caller => ({
  headers,
  lookup: kind,
  after: kind,
});

const CALLERS: Record<string, Caller> = {
  anonymous: same({}, 'none'),
  'a cookie that does not count': same({ cookie: 'ab=1' }, 'cookies'),
  'the session cookie': same({ cookie: 'ab=1; sid=1' }, 'credentialed'),
  Authorization: same({ authorization: 'Bearer t' }, 'credentialed'),
  'an API key': same({ 'x-api-key': 'k' }, 'credentialed'),
  'a header the application named': same({ 'x-ticket': 't' }, 'credentialed'),
  'signed in before the cache': same({ 'x-test-before': 'user' }, 'credentialed'),
  'access decided before the cache': same({ 'x-test-before': 'decided' }, 'credentialed'),
  'signed in after the cache': {
    headers: { 'x-test-after': 'user' },
    lookup: 'none',
    after: 'credentialed',
  },
  'access decided after the cache': {
    headers: { 'x-test-after': 'decided' },
    lookup: 'none',
    after: 'credentialed',
  },
};

/** The response kinds, and which callers may have one stored or served. */
const RESPONSES: Record<string, { headers: Record<string, string>; shared: readonly Class[] }> = {
  plain: { headers: {}, shared: ['none', 'cookies'] },
  public: {
    headers: { 'cache-control': 'public, max-age=60' },
    shared: ['none', 'cookies', 'credentialed'],
  },
  private: { headers: { 'cache-control': 'private, max-age=60' }, shared: [] },
  'public, varying on a credential': {
    headers: { 'cache-control': 'public', vary: 'Authorization' },
    shared: ['none'],
  },
  'varying on the named header': { headers: { vary: 'X-Ticket' }, shared: ['none'] },
};

function identify(which: string) {
  return async (ctx: IRequestContext, next: () => Promise<void>): Promise<void> => {
    const act = ctx.request.headers.get(which);
    if (act === 'user') ctx.request.user = { id: 'u1', roles: [] };
    if (act === 'decided') markAccessDecided(ctx);
    await next();
  };
}

let runs = 0;
const app = createApplication({
  plugins: [
    RuntimePlugin(),
    CachePlugin(),
    {
      name: 'routes',
      version: '1.0.0',
      register(ctx: IPluginContext): void {
        ctx.router.get('/page/:cell/:kind', {
          middleware: [
            identify('x-test-before'),
            cacheMiddleware({ credentialCookies: ['sid'], credentialHeaders: ['X-Ticket'] }),
            identify('x-test-after'),
          ],
          handler: async (c: IRequestContext) => {
            runs++;
            // Long enough for a request sent at the same time to reach the cache.
            await new Promise((resolve) => setTimeout(resolve, 3));
            const kind = decodeURIComponent(c.request.url.split('/').at(-1)!);
            c.response.setHeaders(RESPONSES[kind]!.headers);
            return c.response.text(`for ${c.request.headers.get('x-who')}`);
          },
        });
      },
    },
  ],
});

beforeAll(() => app.start());
afterAll(() => app.stop());

let cells = 0;
async function pair(
  first: Caller,
  second: Caller,
  kind: string,
  together: boolean,
): Promise<{ runs: number; bodies: string[]; second: string | null }> {
  const url = `http://localhost/page/${++cells}/${encodeURIComponent(kind)}`;
  const send = (caller: Caller, who: string) =>
    app.inject({ method: 'GET', url, headers: { ...caller.headers, 'x-who': who } });
  runs = 0;
  const one = send(first, 'one');
  if (!together) await one;
  const both = await Promise.all([one, send(second, 'two')]);
  return {
    runs,
    bodies: both.map((response) => String(response.body)),
    second: both[1].headers.get('x-cache'),
  };
}

describe.each(Object.entries(CALLERS))('a response made for: %s', (_, first) => {
  it.each([false, true])(
    'is served to nobody else it is not for (together: %s)',
    async (together) => {
      const wrong: unknown[] = [];
      for (const [name, second] of Object.entries(CALLERS)) {
        for (const [kind, { shared }] of Object.entries(RESPONSES)) {
          const storable = shared.includes(first.after);
          const given = together
            ? storable && first.lookup === 'none' && second.lookup === 'none'
            : storable && shared.includes(second.lookup);
          const expected = given
            ? { runs: 1, bodies: ['for one', 'for one'], second: together ? 'COALESCED' : 'HIT' }
            : { runs: 2, bodies: ['for one', 'for two'], second: 'MISS' };
          const actual = await pair(first, second, kind, together);
          if (JSON.stringify(actual) !== JSON.stringify(expected)) {
            wrong.push({ second: name, kind, expected, actual });
          }
        }
      }
      expect(wrong).toEqual([]);
    },
  );
});
