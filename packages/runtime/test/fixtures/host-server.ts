/**
 * Child server for the host rule: one route that answers with the URL and host
 * the application saw, and a logger writing JSON lines to stdout. Arguments:
 * the port, and `http2` for the cleartext HTTP/2 listener.
 *
 * @module
 */
import process from 'node:process';

import { CAPABILITIES } from '@setu-ts/common';
import type { ILogger, LogMetadata } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';

import { RuntimePlugin } from '../../src/index.ts';

const [, , port, protocol] = process.argv;

const line =
  (level: string) =>
  (msg: string, metadata?: LogMetadata): void => {
    process.stdout.write(`${JSON.stringify({ level, msg, ...metadata })}\n`);
  };
const logger: ILogger = {
  level: 'info',
  fatal: line('fatal'),
  error: line('error'),
  warn: line('warn'),
  info: () => {},
  debug: () => {},
  trace: () => {},
  child: () => logger,
};

const app = createApplication({
  plugins: [
    RuntimePlugin(protocol === 'http2' ? { http2: true } : {}),
    {
      name: 'json-logger',
      version: '1.0.0',
      provides: [CAPABILITIES.LOGGER],
      register: (ctx) => {
        ctx.services.register(CAPABILITIES.LOGGER, logger);
      },
    },
  ],
});
app.router.get('/seen', (ctx) => {
  const url = new URL(ctx.request.url);
  return ctx.response.json({ host: url.host, user: url.username, path: ctx.request.path });
});
await app.start({ port: Number(port), hostname: '127.0.0.1' });
line('info')('ready');
