/**
 * A Worker that traces its requests and exports the spans over OTLP. The batch
 * timer is a minute long, so a span that arrives was flushed by the request.
 *
 * @module
 */
import { waitUntil } from 'cloudflare:workers';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { LoggerPlugin } from '@setu-ts/logger-plugin';
import { RuntimePlugin } from '@setu-ts/runtime';
import { TelemetryPlugin } from '@setu-ts/telemetry-plugin';

interface Env {
  readonly ENDPOINT: string;
  readonly PROCESSOR: 'simple' | 'batch';
}

let booted: Promise<IKernelApplication> | undefined;

/** Builds the app once per isolate. */
async function build(env: Env): Promise<IKernelApplication> {
  const app = createApplication({
    plugins: [
      RuntimePlugin({ platform: 'cloudflare-workers', waitUntil }),
      LoggerPlugin({ level: 'warn' }),
      TelemetryPlugin({
        serviceName: 'edge',
        exporter: 'otlp',
        endpoint: env.ENDPOINT,
        spanProcessor: env.PROCESSOR,
        ...(env.PROCESSOR === 'batch' ? { batch: { scheduledDelayMillis: 60_000 } } : {}),
      }),
    ],
  });
  app.router.get('/x', { handler: (ctx) => ctx.response.text('ok') });
  await app.start();
  return app;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const app = await (booted ??= build(env));
    return await app.fetch(request);
  },
};
