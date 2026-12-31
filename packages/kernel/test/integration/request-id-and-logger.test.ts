/** The request id on the answer, and the request's own logger. */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { ILogger, IPlugin, LogMetadata } from '@setu-ts/common';
import { RuntimePlugin } from '@setu-ts/runtime';
import { createApplication } from '../../src/index.ts';
import type { ApplicationOptions } from '../../src/index.ts';
import { recordingLogger, withMessage } from '../fixtures/recording-logger.ts';
import type { LogCall } from '../fixtures/recording-logger.ts';
import { runtimePlugin } from '../fixtures/runtime-plugin.ts';

/** An application whose handlers keep the id they saw. */
async function start(
  options: ApplicationOptions = {},
  plugins: IPlugin[] = [],
  runtime: IPlugin = runtimePlugin(),
) {
  const seen: string[] = [];
  const app = createApplication({ ...options, plugins: [runtime, ...plugins] });
  app.router.get('/json', (ctx) => {
    seen.push(ctx.id);
    return ctx.response.json({ ok: true });
  });
  app.router.get('/headers', (ctx) => {
    seen.push(ctx.id);
    ctx.response.header('x-other', '1');
    return ctx.response.text('ok');
  });
  app.router.get('/own', (ctx) => {
    seen.push(ctx.id);
    ctx.response.header('X-Request-Id', 'from-the-gateway');
    return ctx.response.text('ok');
  });
  app.router.get('/stream', (ctx) => {
    seen.push(ctx.id);
    return ctx.response.stream(new Response('streamed').body!);
  });
  app.router.get('/empty', (ctx) => {
    seen.push(ctx.id);
    ctx.response.status(204);
    return ctx.response.send();
  });
  app.router.get('/boom', (ctx) => {
    seen.push(ctx.id);
    throw new Error('boom');
  });
  app.router.get('/logged', (ctx) => {
    seen.push(ctx.id);
    ctx.logger?.info('handled', { part: 1 });
    return ctx.response.json({ same: ctx.logger === ctx.logger, has: ctx.logger !== undefined });
  });
  await app.start();
  const get = (path: string) => app.inject({ method: 'GET', url: `http://localhost${path}` });
  return { app, seen, get };
}

describe('the X-Request-Id header', () => {
  it('carries ctx.id on every kind of answer', async () => {
    const { app, seen, get } = await start({}, [], RuntimePlugin());
    try {
      for (const path of ['/json', '/headers', '/stream', '/empty', '/boom']) {
        const answer = await app.fetch(new Request(`http://localhost${path}`));
        await answer.arrayBuffer();
        expect(answer.headers.get('x-request-id'), path).toBe(seen.at(-1));
      }
      expect(new Set(seen).size).toBe(seen.length);
      expect((await get('/nowhere')).headers.get('x-request-id')).toMatch(/.+/);
      const type = (await get('/json')).headers.get('content-type');
      expect(type).toContain('application/json');
      expect((await get('/headers')).headers.get('x-other')).toBe('1');
    } finally {
      await app.stop();
    }
  });

  it('keeps a header the application set', async () => {
    const { app, get } = await start();
    try {
      expect((await get('/own')).headers.get('x-request-id')).toBe('from-the-gateway');
    } finally {
      await app.stop();
    }
  });

  it('is left out with requestIdHeader: false', async () => {
    const { app, get } = await start({ requestIdHeader: false });
    try {
      for (const path of ['/json', '/headers', '/boom', '/nowhere']) {
        expect((await get(path)).headers.has('x-request-id'), path).toBe(false);
      }
    } finally {
      await app.stop();
    }
  });
});

describe('ctx.logger', () => {
  it('writes the request id on its lines, and is one object per request', async () => {
    const calls: LogCall[] = [];
    const write = (bound: LogMetadata): ILogger => {
      const at =
        (level: LogCall['level']) =>
        (message: string, metadata?: LogMetadata): void =>
          void calls.push({ level, message, metadata: { ...bound, ...metadata } });
      return {
        level: 'trace',
        fatal: at('fatal'),
        error: at('error'),
        warn: at('warn'),
        info: at('info'),
        debug: at('debug'),
        trace: at('trace'),
        child: (more) => write({ ...bound, ...more }),
      };
    };
    const plugin: IPlugin = {
      ...recordingLogger(calls),
      register: (ctx) => ctx.services.register(CAPABILITIES.LOGGER, write({})),
    };
    const { app, seen, get } = await start({}, [plugin]);
    try {
      expect((await get('/logged')).json()).toEqual({ same: true, has: true });
      expect(withMessage(calls, 'handled')[0]?.metadata).toEqual({
        requestId: seen.at(-1),
        part: 1,
      });
    } finally {
      await app.stop();
    }
  });

  it('still writes when the logger cannot add the id', async () => {
    const calls: LogCall[] = [];
    const logger = {
      level: 'info',
      info: (message: string, metadata?: LogMetadata) =>
        void calls.push({ level: 'info', message, metadata }),
      child: () => {
        throw new Error('no bindings here');
      },
    } as unknown as ILogger;
    const plugin: IPlugin = {
      ...recordingLogger(calls),
      register: (ctx) => ctx.services.register(CAPABILITIES.LOGGER, logger),
    };
    const { app, get } = await start({}, [plugin]);
    try {
      expect((await get('/logged')).statusCode).toBe(200);
      expect(withMessage(calls, 'handled')).toHaveLength(1);
    } finally {
      await app.stop();
    }
  });

  it('is absent without a logger', async () => {
    const { app, get } = await start();
    try {
      expect((await get('/logged')).json()).toEqual({ same: true, has: false });
    } finally {
      await app.stop();
    }
  });
});
