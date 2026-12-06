import { beforeEach, describe, expect, it } from 'vitest';
import type { RouteDefinition } from '@setu-ts/common';
import { ApiOperation, ApiTags, Controller, Get } from '../../src/index.ts';
import { DecoratorPlugin } from '../../src/plugin/decorator-plugin.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';

/** Extracts the RouteDefinition a plugin registered (always a RouteDefinition). */
function asRouteDef(route: unknown): RouteDefinition {
  return route as RouteDefinition;
}

describe('method-level OpenAPI tags', () => {
  beforeEach(() => metadataStore.clear());

  it('lists a method @ApiTags after the controller tags', async () => {
    @Controller('/users')
    @ApiTags('Users')
    class Users {
      @Get('/')
      @ApiTags('Admin')
      list() {
        return [];
      }
    }
    const { ctx, routes } = createFakeContext();
    await DecoratorPlugin({ controllers: [Users] }).register(ctx);
    expect(asRouteDef(routes[0].route).schema?.tags).toEqual(['Users', 'Admin']);
  });

  it('lists @ApiOperation tags after the controller tags', async () => {
    @Controller('/users')
    @ApiTags('Users')
    class Users {
      @Get('/')
      @ApiOperation({ tags: ['Reports'] })
      list() {
        return [];
      }
    }
    const { ctx, routes } = createFakeContext();
    await DecoratorPlugin({ controllers: [Users] }).register(ctx);
    expect(asRouteDef(routes[0].route).schema?.tags).toEqual(['Users', 'Reports']);
  });

  it('lists a repeated tag once after the controller tags', async () => {
    @Controller('/users')
    @ApiTags('Users')
    class Users {
      @Get('/')
      @ApiTags('Users')
      list() {
        return [];
      }
    }
    const { ctx, routes } = createFakeContext();
    await DecoratorPlugin({ controllers: [Users] }).register(ctx);
    expect(asRouteDef(routes[0].route).schema?.tags).toEqual(['Users']);
  });

  it('lists a tag repeated across class and operation once', async () => {
    @Controller('/users')
    @ApiTags('Users')
    class Users {
      @Get('/')
      @ApiOperation({ tags: ['Users', 'Reports'] })
      list() {
        return [];
      }
    }
    const { ctx, routes } = createFakeContext();
    await DecoratorPlugin({ controllers: [Users] }).register(ctx);
    expect(asRouteDef(routes[0].route).schema?.tags).toEqual(['Users', 'Reports']);
  });

  it('lists only the controller tags when the method declares none', async () => {
    @Controller('/users')
    @ApiTags('Users')
    class Users {
      @Get('/')
      list() {
        return [];
      }
    }
    const { ctx, routes } = createFakeContext();
    await DecoratorPlugin({ controllers: [Users] }).register(ctx);
    expect(asRouteDef(routes[0].route).schema?.tags).toEqual(['Users']);
  });
});
