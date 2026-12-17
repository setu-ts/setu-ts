/**
 * `@RouteName` records a name; the kernel owns the name rules.
 *
 * @module
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { RouteRegistrationError } from '@setu-ts/common';
import type { RouteDefinition } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { Controller, Get, Post, RouteName } from '../../src/index.ts';
import { DecoratorPlugin } from '../../src/plugin/decorator-plugin.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';

describe('@RouteName', () => {
  beforeEach(() => {
    metadataStore.clear();
  });

  it('sets RouteDefinition.name at registration', async () => {
    @Controller('/users')
    class C {
      @Get('/:id')
      @RouteName('users.show')
      show() {
        return {};
      }
    }
    const { ctx, routes } = createFakeContext();
    await DecoratorPlugin({ controllers: [C] }).register(ctx);
    expect(routes).toHaveLength(1);
    expect((routes[0]!.route as RouteDefinition).name).toBe('users.show');
  });

  it('refuses a name on a method with multiple bindings in the registration context', async () => {
    @Controller('/users')
    class C {
      @Get('/')
      @Post('/')
      @RouteName('users.index')
      index() {
        return {};
      }
    }
    const { ctx, routes } = createFakeContext();
    await expect(DecoratorPlugin({ controllers: [C] }).register(ctx)).rejects.toThrow(/C\.index/);
    expect(routes).toHaveLength(0);
  });

  it('refuses a name on a method with multiple bindings at application start', async () => {
    @Controller('/users')
    class C {
      @Get('/')
      @Post('/')
      @RouteName('users.index')
      index() {
        return {};
      }
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ controllers: [C] })],
    });
    await expect(app.start()).rejects.toThrow(/C\.index/);
  });

  it('keeps the upper @RouteName when applied twice', async () => {
    @Controller('/users')
    class C {
      @Get('/')
      @RouteName('upper')
      @RouteName('lower')
      index() {
        return {};
      }
    }
    const { ctx, routes } = createFakeContext();
    await DecoratorPlugin({ controllers: [C] }).register(ctx);
    // Decorators evaluate bottom-up, so 'lower' applies first and 'upper' wins.
    expect((routes[0]!.route as RouteDefinition).name).toBe('upper');
  });

  it("keeps the kernel's duplicate-name refusal across controllers", async () => {
    @Controller('/a')
    class A {
      @Get('/')
      @RouteName('shared')
      one() {
        return {};
      }
    }
    @Controller('/b')
    class B {
      @Get('/')
      @RouteName('shared')
      two() {
        return {};
      }
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ controllers: [A, B] })],
    });
    let caught: unknown;
    try {
      await app.start();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RouteRegistrationError);
    expect((caught as RouteRegistrationError).reason).toBe('duplicate-name');
    expect((caught as Error).message).toContain("'shared'");
  });

  it('reaches urlFor through the kernel', async () => {
    @Controller('/users')
    class C {
      @Get('/:id')
      @RouteName('users.show')
      show() {
        return {};
      }
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ controllers: [C] })],
    });
    await app.start();
    try {
      expect(app.router.urlFor('users.show', { id: '7' })).toBe('/users/7');
    } finally {
      await app.stop();
    }
  });
});
