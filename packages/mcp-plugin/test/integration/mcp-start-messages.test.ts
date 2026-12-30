import { it, expect } from 'vitest';
import { CAPABILITIES, withJsonSchema } from '@setu-ts/common';
import type { ILogger, IPlugin } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { OpenApiPlugin } from '../../../openapi-plugin/src/index.ts';
import { McpPlugin } from '../../src/index.ts';
import { declaration } from '../fixtures.ts';

function recordingLogger(): ILogger & {
  readonly records: Array<{ level: string; message: string }>;
} {
  const records: Array<{ level: string; message: string }> = [];
  const at =
    (level: string) =>
    (message: string): void => {
      records.push({ level, message });
    };
  const logger: ILogger & { readonly records: typeof records } = {
    level: 'trace',
    records,
    fatal: at('fatal'),
    error: at('error'),
    warn: at('warn'),
    info: at('info'),
    debug: at('debug'),
    trace: at('trace'),
    child: () => logger,
  };
  return logger;
}

it('starts without the SDK responseMode line or an unenforced-schema warning for /mcp', async () => {
  const logger = recordingLogger();
  const loggerPlugin: IPlugin = {
    name: 'recording-logger',
    version: '1',
    provides: [CAPABILITIES.LOGGER],
    register(ctx) {
      ctx.services.register(CAPABILITIES.LOGGER, logger);
    },
  };
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      loggerPlugin,
      OpenApiPlugin({ title: 'Test', version: '1' }),
      McpPlugin({ tools: [declaration] }),
    ],
  });
  app.router.get('/items/:id', {
    schema: { security: [] },
    handler: (ctx) => ctx.response.json({ id: ctx.params.id }),
  });
  app.router.get('/documented-only', {
    schema: {
      security: [],
      response: {
        200: withJsonSchema({ type: 'object', properties: { ok: { type: 'boolean' } } }),
      },
    },
    handler: (ctx) => ctx.response.json({ ok: true }),
  });
  await app.start();
  try {
    const warnings = logger.records.filter((record) => record.level === 'warn');
    expect(warnings.map((record) => record.message).join('\n')).not.toContain('responseMode');
    expect(warnings.map((record) => record.message).join('\n')).not.toContain('POST /mcp');
    // Control: the same start warning channel does fire for a documentation-only
    // schema on another route, so the absence above is not an unwired logger.
    expect(warnings.map((record) => record.message).join('\n')).toContain('GET /documented-only');
    expect(warnings.map((record) => record.message).join('\n')).toContain(
      'Response schemas that cannot be enforced',
    );
  } finally {
    await app.stop();
  }
});
