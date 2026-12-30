/**
 * What a decorated method that returns nothing sends: an empty body and no
 * media type, unless the route declares a response schema that checks it.
 *
 * @module
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod-v4';
import { RuntimePlugin } from '@setu-ts/runtime';
import { createTestApp } from '@setu-ts/testing';
import { ValidationPlugin } from '@setu-ts/validation-plugin';
import type { IKernelApplication } from '@setu-ts/kernel';

import {
  ApiResponse,
  Controller,
  DecoratorPlugin,
  Delete,
  Get,
  HttpCode,
  ResponseHeader,
} from '../../src/index.ts';

@Controller('/items')
class ItemsController {
  @Delete('/plain')
  plain(): void {}

  @Delete('/async')
  async later(): Promise<void> {
    await Promise.resolve();
  }

  @HttpCode(202)
  @ResponseHeader('Content-Type', 'text/plain')
  @Delete('/typed')
  typed(): void {}

  @ApiResponse({ status: 200, description: 'Removed.' })
  @ApiResponse({ status: 404, schema: z.object({ detail: z.string() }) })
  @Delete('/described')
  described(): void {}

  @ApiResponse({ status: 200, schema: z.object({ id: z.string() }) })
  @Get('/declared')
  declared(): unknown {
    return undefined;
  }

  @Get('/null')
  empty(): null {
    return null;
  }
}

describe('a decorated method that returns nothing', () => {
  let app: IKernelApplication;

  beforeEach(async () => {
    app = await createTestApp({
      plugins: [
        RuntimePlugin(),
        ValidationPlugin(),
        DecoratorPlugin({ controllers: [ItemsController] }),
      ],
    });
  });

  afterEach(async () => {
    await app.stop();
  });

  const call = (method: string, path: string): Promise<Response> =>
    Promise.resolve(app.fetch(new Request(`http://local/items/${path}`, { method })));

  it.each(['plain', 'async', 'described'])(
    'sends an empty 200 without a type: %s',
    async (path) => {
      const res = await call('DELETE', path);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBeNull();
      expect(await res.text()).toBe('');
    },
  );

  it('keeps the status and the type the route sets itself', async () => {
    const res = await call('DELETE', 'typed');
    expect(res.status).toBe(202);
    expect(res.headers.get('content-type')).toBe('text/plain');
    expect(await res.text()).toBe('');
  });

  it('still checks a missing value against a declared schema', async () => {
    const res = await call('GET', 'declared');
    expect(res.status).toBe(500);
  });

  it('still sends null as JSON', async () => {
    const res = await call('GET', 'null');
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(await res.text()).toBe('null');
  });
});
