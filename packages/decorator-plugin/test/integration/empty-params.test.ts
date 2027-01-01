/**
 * An override carrying `@Params()` with no sources declares no parameters:
 * it drops the ones inherited from the base method.
 *
 * @module
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { Controller, DecoratorPlugin, Get, Param, Params, Query } from '../../src/index.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';

describe('an override with an empty @Params()', () => {
  beforeEach(() => {
    metadataStore.clear();
  });

  it('gets no arguments', async () => {
    const seen: number[] = [];
    @Controller('/base')
    class Base {
      @Get('/:id')
      @Params(Param('id'))
      show(id: string): string {
        return id;
      }
    }
    @Controller('/empty')
    class Empty extends Base {
      @Get('/:id')
      @Params()
      override show(): string {
        seen.push(arguments.length);
        return 'empty';
      }
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ controllers: [Empty] })],
    });
    try {
      await app.start();
      const res = await app.inject({ method: 'GET', url: '/empty/42' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toBe('empty');
      expect(seen).toEqual([0]);
    } finally {
      await app.stop();
    }
  });

  it('still inherits parameters when the override has no @Params', async () => {
    const seen: number[] = [];
    @Controller('/base')
    class Base {
      @Get('/:id')
      @Params(Param('id'))
      show(id: string): string {
        return id;
      }
    }
    @Controller('/inherited')
    class Inherited extends Base {
      @Get('/:id')
      override show(id: string): string {
        seen.push(arguments.length);
        return id;
      }
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ controllers: [Inherited] })],
    });
    try {
      await app.start();
      const res = await app.inject({ method: 'GET', url: '/inherited/42' });
      expect(res.json()).toBe('42');
      expect(seen).toEqual([1]);
    } finally {
      await app.stop();
    }
  });

  it('replaces inherited parameters with its own sources', async () => {
    @Controller('/base')
    class Base {
      @Get('/:id')
      @Params(Param('id'))
      show(id: string): string {
        return id;
      }
    }
    @Controller('/own')
    class Own extends Base {
      @Get('/search')
      @Params(Query('q'))
      override show(q: string | undefined): string {
        return q ?? '';
      }
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ controllers: [Own] })],
    });
    try {
      await app.start();
      const res = await app.inject({ method: 'GET', url: '/own/search?q=hi' });
      expect(res.json()).toBe('hi');
    } finally {
      await app.stop();
    }
  });
});
