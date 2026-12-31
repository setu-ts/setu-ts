import { describe, expect, it } from 'vitest';
import type { ILogger, IPlugin } from '@setu-ts/common';
import { CAPABILITIES, respondWithError } from '@setu-ts/common';
import { createTestApp } from '@setu-ts/testing';
import { RuntimePlugin } from '@setu-ts/runtime';
import { errorHandler, notFound } from '../../src/index.ts';
import type { ErrorHandlerOptions, HttpError } from '../../src/index.ts';

const lines: string[] = [];
const write = (message: string) => void lines.push(message);
const logging: IPlugin = {
  name: 'recording-logger',
  version: '1.0.0',
  provides: [CAPABILITIES.LOGGER],
  register(ctx) {
    ctx.services.register(CAPABILITIES.LOGGER, { warn: write, error: write } as unknown as ILogger);
  },
};

async function ask(options: ErrorHandlerOptions, ...urls: string[]) {
  lines.length = 0;
  const app = await createTestApp({ plugins: [RuntimePlugin(), logging], autoStart: false });
  app.middleware.add(errorHandler(options), { priority: 0 });
  app.middleware.add(
    async (ctx, next) => {
      if (ctx.request.path === '/tenant') {
        respondWithError(ctx, { status: 404, title: 'Unknown Tenant', detail: 'No such tenant' });
        return undefined;
      }
      if (ctx.request.path === '/own') return ctx.response.status(404).text('own words');
      await next();
      if (ctx.request.path === '/late') return ctx.response.status(404).text('late page');
      return ctx.request.path === '/moved' ? ctx.response.status(200).text('replaced') : undefined;
    },
    { priority: 10 },
  );
  app.router.get('/thrown', () => {
    throw notFound('No such book');
  });
  app.router.get('/answered', (ctx) => {
    respondWithError(ctx, { status: 404, title: 'Not Found' });
    return ctx.response.status(404) as never;
  });
  await app.start();
  try {
    const answers: string[] = [];
    for (const url of urls) {
      const answer = await app.inject({ method: 'GET', url });
      const type = answer.headers.get('content-type')?.split(';')[0];
      answers.push(`${answer.statusCode} ${type} ${answer.body}`);
    }
    return answers;
  } finally {
    await app.stop();
  }
}

const respond: ErrorHandlerOptions['respond'] = (error: HttpError, ctx) =>
  ctx.response.html(`<p>${error.statusCode} ${error.message}</p>`);

describe('respondToUnmatched', () => {
  it('lets respond answer an address without a route, and logs nothing for it', async () => {
    expect(await ask({ respond, respondToUnmatched: true }, '/nowhere')).toEqual([
      '404 text/html <p>404 Not Found</p>',
    ]);
    expect(lines).toEqual([]);
  });

  it('leaves every other answer as it was written', async () => {
    const [tenant, own, late, moved, answered] = await ask(
      { respond, respondToUnmatched: true },
      '/tenant',
      '/own',
      '/late',
      '/moved',
      '/answered',
    );
    expect(tenant).toContain('404 application/json');
    expect(own).toBe('404 text/plain own words');
    expect(late).toBe('404 text/plain late page');
    expect(moved).toBe('200 text/plain replaced');
    expect(answered).toContain('404 application/json');
  });

  it('keeps the configured format when off, or when respond gives nothing', async () => {
    const problem = /^404 application\/problem\+json .*"title":"Not Found"/;
    const [off] = await ask({ respond, format: 'rfc9457' }, '/nowhere');
    expect(off).toMatch(problem);
    const [skipped] = await ask(
      { respond: () => undefined, respondToUnmatched: true, format: 'rfc9457' },
      '/nowhere',
    );
    expect(skipped).toMatch(problem);
  });

  it('is refused without respond, and when it is not a boolean', () => {
    expect(() => errorHandler({ respondToUnmatched: true })).toThrow(
      "exceptions: 'respondToUnmatched' needs 'respond'",
    );
    expect(() => errorHandler({ respond, respondToUnmatched: 'true' as never })).toThrow(
      "'respondToUnmatched' must be a boolean",
    );
    expect(() => errorHandler({ respondToUnmatched: false })).not.toThrow();
  });
});
