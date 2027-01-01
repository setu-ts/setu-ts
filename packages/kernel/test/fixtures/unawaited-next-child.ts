/**
 * Child server with a throwing handler behind a middleware that does not await
 * `next()`. Arguments: the port, then the mode — `global` for a global
 * middleware, `route` for a route middleware, `observed` for the global one
 * with diagnostics on.
 *
 * @module
 */
import process from 'node:process';

import { RuntimePlugin } from '@setu-ts/runtime';

import { createApplication } from '../../src/index.ts';

const port = Number(process.argv[2]);
const mode = process.argv[3] ?? 'global';

const voidNext = (_ctx: unknown, next: () => Promise<void>): void => {
  void next();
};

const app = createApplication({
  plugins: [RuntimePlugin()],
  ...(mode === 'observed' ? { diagnostics: {} } : {}),
});
app.router.get('/answers/ok', (ctx) => ctx.response.text('answered'));
if (mode === 'route') {
  app.router.get('/answers/thrown', {
    middleware: [voidNext],
    handler: (): Promise<never> => Promise.reject(new Error('the handler failed alone')),
  });
} else {
  app.middleware.add(voidNext);
  app.router.get('/answers/thrown', (): Promise<never> =>
    Promise.reject(new Error('the handler failed alone')),
  );
}
await app.start({ port, hostname: '127.0.0.1' });
process.stdout.write('{"msg":"ready"}\n');
