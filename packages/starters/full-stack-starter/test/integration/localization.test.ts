/**
 * M143l §3.12 — the full-stack starter's localization arm end-to-end: a real
 * kernel application from `createFullStackApp({ localization })`, driven over
 * `inject()`. The starter's internal plugin registers the request-bound
 * `REQUEST_LOCALIZER` under the token a loader reads with
 * `resolveRequestService` (the kernel's request-service read); `localizerFor`
 * resolves the request's locale, so `Accept-Language: de` answers in German.
 *
 * @module
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RequestServiceUnavailableError, resolveRequestService } from '@setu-ts/common';
import type { ILocalizer } from '@setu-ts/common';

import { createFullStackApp, REQUEST_LOCALIZER } from '../../src/index.ts';

let app: IKernelApplication | undefined;

afterEach(async () => {
  await app?.stop();
  app = undefined;
});

async function startApp(
  beforeStart?: (app: IKernelApplication) => void,
): Promise<IKernelApplication> {
  app = createFullStackApp({
    localization: {
      supportedLocales: ['en', 'de'],
      catalogues: {
        en: { greeting: 'Hello {name}' },
        de: { greeting: 'Hallo {name}' },
      },
    },
  });
  app.router.get('/greeting', (ctx) =>
    ctx.response.text(resolveRequestService(ctx, REQUEST_LOCALIZER).t('greeting', { name: 'Ada' })),
  );
  beforeStart?.(app);
  await app.start();
  return app;
}

describe('full-stack-starter / localization arm', () => {
  it('resolves the de localizer for a loader under Accept-Language: de', async () => {
    const started = await startApp();
    const response = await started.inject({
      method: 'GET',
      url: '/greeting',
      headers: { 'accept-language': 'de' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('Hallo Ada');
  });

  it('control: resolves the en localizer under Accept-Language: en', async () => {
    const started = await startApp();
    const response = await started.inject({
      method: 'GET',
      url: '/greeting',
      headers: { 'accept-language': 'en' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('Hello Ada');
  });

  it('one request-bound instance per request: the loader and kernel code share it', async () => {
    let kernelSide: ILocalizer | undefined;
    const started = await startApp((app) => {
      app.middleware.add(
        async (ctx, next) => {
          kernelSide = resolveRequestService(ctx, REQUEST_LOCALIZER);
          await next();
        },
        { name: 'kernel-side', priority: 500 },
      );
    });
    const response = await started.inject({
      method: 'GET',
      url: '/greeting',
      headers: { 'accept-language': 'de' },
    });
    expect(response.body).toBe('Hallo Ada');
    expect(kernelSide).toBeDefined();
    expect(kernelSide?.locale).toBe('de');
  });

  it('without the arm, the token is unregistered and the read refuses', async () => {
    const plain = createFullStackApp();
    plain.router.get('/greeting', (ctx) => {
      try {
        resolveRequestService(ctx, REQUEST_LOCALIZER);
        return ctx.response.text('unreachable');
      } catch (error) {
        return ctx.response.text(
          error instanceof RequestServiceUnavailableError ? 'refused' : 'other',
        );
      }
    });
    await plain.start();
    const response = await plain.inject({ method: 'GET', url: '/greeting' });
    expect(response.body).toBe('refused');
    await plain.stop();
  });
});
