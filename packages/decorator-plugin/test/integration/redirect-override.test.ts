/**
 * Overriding an inherited `@Redirect` with `@ResponseHeader('Location')`
 * alone is refused: the inherited redirect still writes `Location`. The
 * working form declares `@HttpCode` and the header together.
 *
 * @module
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import {
  Controller,
  DecoratorPlugin,
  Get,
  HttpCode,
  Redirect,
  ResponseHeader,
} from '../../src/index.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';

describe('overriding an inherited @Redirect', () => {
  beforeEach(() => {
    metadataStore.clear();
  });

  it("refuses @ResponseHeader('Location') alone on the override", async () => {
    @Controller('/base')
    class Base {
      @Get('/go')
      @Redirect('/target', 301)
      go(): void {}
    }
    @Controller('/child')
    class Child extends Base {
      @Get('/go')
      @ResponseHeader('Location', '/other')
      override go(): void {}
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ controllers: [Child] })],
    });
    await expect(app.start()).rejects.toThrow(/Location/);
    await app.stop();
  });

  it('works with @HttpCode and the header declared together', async () => {
    @Controller('/base')
    class Base {
      @Get('/go')
      @Redirect('/target', 301)
      go(): void {}
    }
    @Controller('/child')
    class Child extends Base {
      @Get('/go')
      @HttpCode(301)
      @ResponseHeader('Location', '/other')
      override go(): void {}
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ controllers: [Child] })],
    });
    try {
      await app.start();
      const res = await app.inject({ method: 'GET', url: '/child/go' });
      expect(res.statusCode).toBe(301);
      expect(res.headers.get('location')).toBe('/other');
    } finally {
      await app.stop();
    }
  });
});
