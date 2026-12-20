import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IPlugin, IPluginContext } from '@setu-ts/common';

import { createApplication } from '../../src/application/application.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { recordingLogger, withMessage } from '../fixtures/recording-logger.ts';
import type { LogCall } from '../fixtures/recording-logger.ts';

/** Creates the fake runtime required to start a kernel application. */
function runtimePlugin(): IPlugin {
  const fake = createFakeRuntime();
  return {
    name: 'fake-runtime',
    version: '1.0.0',
    provides: [CAPABILITIES.RUNTIME],
    register(ctx: IPluginContext): void {
      ctx.services.register(CAPABILITIES.RUNTIME, fake.runtime);
      ctx.services.register(CAPABILITIES.HTTP_ADAPTER, fake.adapter);
    },
  };
}

describe('inject signal', () => {
  it('passes the supplied signal to ctx.signal and ctx.request.raw.signal and reports pre-abort', async () => {
    const controller = new AbortController();
    controller.abort();
    const calls: LogCall[] = [];
    const app = createApplication({
      plugins: [runtimePlugin(), recordingLogger(calls)],
    });
    let signal: AbortSignal | undefined;
    let rawSignal: AbortSignal | undefined;
    app.router.get('/signal', (ctx) => {
      signal = ctx.signal;
      rawSignal = ctx.request.raw?.signal;
      ctx.defer?.(() => undefined);
      return ctx.response.text('ok');
    });
    await app.start();

    try {
      const response = await app.inject({
        method: 'GET',
        url: '/signal',
        signal: controller.signal,
      });
      expect(response.statusCode).toBe(200);
      expect(signal).toBe(controller.signal);
      expect(signal?.aborted).toBe(true);
      expect(rawSignal?.aborted).toBe(true);
      expect(withMessage(calls, 'Request aborted before completion')).toHaveLength(1);
    } finally {
      await app.stop();
    }
  });
});
