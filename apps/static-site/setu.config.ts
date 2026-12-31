import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { StaticPlugin } from '@setu-ts/static-plugin';
import type { StaticPluginOptions } from '@setu-ts/static-plugin';

/** The settings the smoke check changes to drive the streaming path. */
export type StaticSiteOverrides = Pick<StaticPluginOptions, 'maxBufferBytes'>;

/** The URL prefix the content-hashed build assets live under. */
const HASHED_ASSET_PREFIX = '/assets/';
/** Hashed assets are addressed by their content, so a year-long cache is safe. */
const IMMUTABLE = 'public, max-age=31536000, immutable';
/** Everything else must revalidate before a cached copy is used. */
const MUST_REVALIDATE = 'public, max-age=0, must-revalidate';

/** Builds the static site, served from `./public` with an SPA fallback, without starting it. */
export function createApp(overrides: StaticSiteOverrides = {}): IKernelApplication {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      StaticPlugin({
        root: './public',
        urlPrefix: '/',
        fallback: 'index.html',
        // Hashed assets carry their content in the name; the rest revalidates.
        cacheControl: (requestPath) =>
          requestPath.startsWith(HASHED_ASSET_PREFIX) ? IMMUTABLE : MUST_REVALIDATE,
        ...overrides,
      }),
    ],
  });

  app.router.get('/health', (ctx) => ctx.response.json({ status: 'ok' }));

  return app;
}
