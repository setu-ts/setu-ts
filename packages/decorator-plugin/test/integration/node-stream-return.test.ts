/**
 * A returned Node stream is refused like a returned web stream.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { Readable } from 'node:stream';
import { CAPABILITIES } from '@setu-ts/common';
import type { ILogger, IPlugin } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { Controller, DecoratorPlugin, Get } from '../../src/index.ts';

function appWith(errors: unknown[][]): ReturnType<typeof createApplication> {
  const logger: ILogger = {
    level: 'error',
    fatal: () => {},
    error: (message, metadata) => {
      errors.push(metadata === undefined ? [message] : [message, metadata]);
    },
    warn: () => {},
    info: () => {},
    debug: () => {},
    trace: () => {},
    child: () => logger,
  };
  return createApplication({
    plugins: [
      RuntimePlugin(),
      {
        name: 'capturing-logger',
        version: '1.0.0',
        provides: [CAPABILITIES.LOGGER],
        register(ctx) {
          ctx.services.register(CAPABILITIES.LOGGER, logger);
        },
      } satisfies IPlugin,
      DecoratorPlugin({ controllers: [Streams] }),
    ],
  });
}

@Controller('/streams')
class Streams {
  @Get('/node')
  node(): unknown {
    return Readable.from(['x']);
  }

  @Get('/pipe-field')
  pipeField(): unknown {
    return { pipe: 'a string, not a stream' };
  }
}

describe('a returned Node stream', () => {
  it('is refused with the same 500 as a web stream, naming class and method', async () => {
    const errors: unknown[][] = [];
    const app = appWith(errors);
    try {
      await app.start();
      const res = await app.inject({ method: 'GET', url: '/streams/node' });
      expect(res.statusCode).toBe(500);
      expect(JSON.stringify(errors)).toContain('UnsupportedReturnValueError');
      expect(JSON.stringify(errors)).toContain('Streams.node');
      expect(JSON.stringify(errors)).toContain('Node stream');
    } finally {
      await app.stop();
    }
  });

  it('still sends a plain object with a string field called pipe as JSON', async () => {
    const app = appWith([]);
    try {
      await app.start();
      const res = await app.inject({ method: 'GET', url: '/streams/pipe-field' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ pipe: 'a string, not a stream' });
    } finally {
      await app.stop();
    }
  });
});
