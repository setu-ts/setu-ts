/**
 * Two installed copies of `@setu-ts/decorator-plugin` in one process.
 *
 * Both copies share the decorator metadata carrier and the pending-writes
 * key, but each copy's decorators write into the metadata store of its own
 * copy. A class decorator therefore marks the carrier with its copy's
 * identity, and the plugin refuses a class whose own metadata names a
 * different copy — while a method decorator of the other copy keeps working,
 * because its deferred write is readable by every copy.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import type { Constructor, MiddlewareFunction } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import * as first from '../../src/index.ts';
import type { DecoratorPluginOptions } from '../../src/index.ts';
import { resolveMetadataSymbol } from '../../src/metadata/pending.ts';
import { assertSameCopy } from '../../src/metadata/package-copy.ts';
import { VERSION } from '../../src/version.ts';

/** The registry key a class decorator marks the carrier's copy list under. */
const COPIES_KEY: symbol = Symbol.for('@setu-ts/decorator-plugin:copies');

/**
 * Loads a real second copy of the package: vitest re-evaluates the module
 * graph, so the copy has its own store, decorators and copy identity, while
 * the registered symbols stay process-global.
 */
async function secondCopy(): Promise<typeof import('../../src/index.ts')> {
  vi.resetModules();
  return await import('../../src/index.ts');
}

/** The error a start refused with, or a thrown failure when the start passed. */
async function refusalOf(options: DecoratorPluginOptions): Promise<Error> {
  const app = createApplication({
    plugins: [RuntimePlugin(), first.DecoratorPlugin(options)],
  });
  try {
    await app.start();
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  await app.stop();
  throw new Error('expected the application to refuse to start');
}

/** Reads a class's OWN metadata carrier, as the decorator runtime installed it. */
function ownCarrierOf(target: Constructor): Record<PropertyKey, unknown> {
  const symbol = resolveMetadataSymbol(Symbol as unknown as { readonly metadata?: symbol });
  const carrier: unknown = Object.getOwnPropertyDescriptor(target, symbol)?.value;
  if (typeof carrier !== 'object' || carrier === null) {
    throw new Error('the class carries no own metadata object');
  }
  return carrier as Record<PropertyKey, unknown>;
}

describe('a class decorated by another installed copy', () => {
  it('refuses a controller wholly decorated by the second copy, naming the class and version', async () => {
    const second = await secondCopy();
    expect(second.Controller).not.toBe(first.Controller);
    @second.Controller('/orders')
    class OrdersController {
      @second.Get('/list')
      list() {
        return { ok: true };
      }
    }
    const error = await refusalOf({ controllers: [OrdersController] });
    expect(error.message).toContain(
      `Class 'OrdersController' is decorated by another installed copy of ` +
        '@setu-ts/decorator-plugin',
    );
    expect(error.message).toContain(`(${VERSION})`);
    expect(error.message).toContain('Install one version of @setu-ts/decorator-plugin');
  });

  it("refuses a base class carrying the second copy's class-level guard, naming base and child", async () => {
    const second = await secondCopy();
    const allow: MiddlewareFunction = (_ctx, next) => next();
    @second.UseGuards(allow)
    class BaseApiController {}
    @first.Controller('/base-mix')
    class ChildController extends BaseApiController {
      @first.Get('/x')
      x() {
        return { ok: true };
      }
    }
    const error = await refusalOf({ controllers: [ChildController] });
    expect(error.message).toContain(
      `Class 'BaseApiController', a base class of 'ChildController',`,
    );
  });

  it('starts when one method guard comes from the second copy, and the guard answers 403', async () => {
    const second = await secondCopy();
    const deny: MiddlewareFunction = (ctx) => ctx.response.status(403).json({ denied: true });
    @first.Controller('/mixed')
    class MixedController {
      @first.Get('/guarded')
      @second.UseGuards(deny)
      guarded() {
        return { ok: true };
      }
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), first.DecoratorPlugin({ controllers: [MixedController] })],
    });
    await app.start();
    try {
      const answer = await app.inject({ method: 'GET', url: 'http://localhost/mixed/guarded' });
      expect(answer.statusCode).toBe(403);
    } finally {
      await app.stop();
    }
  });

  it('refuses the same foreign class through every registration list', async () => {
    const second = await secondCopy();
    @second.Injectable()
    class ForeignService {}
    @second.Policy('foreign')
    class ForeignPolicy {}
    @second.Gateway('/foreign-gateway')
    class ForeignGateway {}
    @second.Module({ controllers: [ForeignGateway], providers: [ForeignService] })
    class ForeignModule {}
    @first.Module({ imports: [ForeignModule] })
    class AppModuleWithImport {}
    @first.Module({ providers: [ForeignService] })
    class AppModuleWithProvider {}
    @first.Module({ controllers: [ForeignGateway] })
    class AppModuleWithController {}

    const cases: readonly (readonly [string, DecoratorPluginOptions, string])[] = [
      ['services', { services: [ForeignService] }, 'ForeignService'],
      ['ingress', { ingress: [ForeignGateway] }, 'ForeignGateway'],
      ['policies', { policies: [ForeignPolicy] }, 'ForeignPolicy'],
      ['modules', { modules: [ForeignModule] }, 'ForeignModule'],
      ['module imports', { modules: [AppModuleWithImport] }, 'ForeignModule'],
      ['module providers', { modules: [AppModuleWithProvider] }, 'ForeignService'],
      ['module controllers', { modules: [AppModuleWithController] }, 'ForeignGateway'],
    ];
    for (const [via, options, decorated] of cases) {
      const error = await refusalOf(options);
      expect(error.message, via).toContain('another installed copy of @setu-ts/decorator-plugin');
      expect(error.message, via).toContain(`'${decorated}'`);
    }
  });

  it('starts and answers when the plugin and the classes come from the same second copy', async () => {
    const second = await secondCopy();
    @second.Controller('/second-copy')
    class SecondCopyController {
      @second.Get('/list')
      list() {
        return { ok: true };
      }
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), second.DecoratorPlugin({ controllers: [SecondCopyController] })],
    });
    await app.start();
    try {
      const answer = await app.inject({
        method: 'GET',
        url: 'http://localhost/second-copy/list',
      });
      expect(answer.statusCode).toBe(200);
      expect(await answer.json()).toEqual({ ok: true });
    } finally {
      await app.stop();
    }
  });

  it('refuses a class decorated by both copies', async () => {
    const second = await secondCopy();
    @first.Controller('/both')
    @second.Version('v9')
    class BothController {
      @first.Get('/x')
      x() {
        return { ok: true };
      }
    }
    const error = await refusalOf({ controllers: [BothController] });
    expect(error.message).toContain(
      `Class 'BothController' is decorated by another installed copy`,
    );
  });

  it('refuses a class whose copy mark a version before 0.15.0 emptied', async () => {
    const second = await secondCopy();
    @second.Controller('/legacy')
    class LegacyController {
      @second.Get('/x')
      x() {
        return { ok: true };
      }
    }
    // Simulate the older copy: its class decorator left no copy mark behind.
    const carrier = ownCarrierOf(LegacyController);
    expect(carrier[COPIES_KEY]).toBeDefined();
    delete carrier[COPIES_KEY];
    const error = await refusalOf({ controllers: [LegacyController] });
    expect(error.message).toContain('a version before 0.15.0');
  });

  it('refuses a class without class decorators that the second copy has read, naming its version', async () => {
    const second = await secondCopy();
    class PlainController {
      @second.Get('/x')
      x() {
        return { ok: true };
      }
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), second.DecoratorPlugin({ controllers: [PlainController] })],
    });
    await app.start();
    await app.stop();
    const error = await refusalOf({ controllers: [PlainController] });
    expect(error.message).toContain(
      `'PlainController' is decorated by another installed copy of @setu-ts/decorator-plugin (${VERSION})`,
    );
  });

  it('reports a discovered file that exports a class of the second copy', async () => {
    const second = await secondCopy();
    @second.Controller('/found')
    class FoundController {}
    const fs = {
      readdir: () => Promise.resolve(['found.ts']),
      stat: () => Promise.resolve({ isDirectory: false, isFile: true }),
    };
    const result = await first.discoverControllers(
      { path: '/app' },
      { fs } as never,
      undefined,
      () => Promise.resolve({ FoundController, helper: () => 1, name: 'x' }),
    );
    expect(result.controllers).toEqual([]);
    expect(result.errors).toEqual([
      {
        file: '/app/found.ts',
        error: expect.stringContaining("Class 'FoundController' is decorated by another installed"),
      },
    ]);
  });

  it('skips only the discovered file whose class extends one of the second copy', async () => {
    const second = await secondCopy();
    const fs = {
      readdir: () => Promise.resolve(['bad.ts', 'good.ts']),
      stat: () => Promise.resolve({ isDirectory: false, isFile: true }),
    };
    const result = await first.discoverControllers(
      { path: '/app' },
      { fs } as never,
      undefined,
      (file) => {
        if (file.includes('bad')) {
          @second.Injectable()
          class Base {}
          @first.Controller('/bad')
          class BadController extends Base {}
          return Promise.resolve({ BadController });
        }
        @first.Controller('/good')
        class GoodController {}
        return Promise.resolve({ GoodController });
      },
    );
    expect(result.controllers.map((found) => found.name)).toEqual(['GoodController']);
    expect(result.errors).toEqual([
      { file: '/app/bad.ts', error: expect.stringContaining("Class 'Base', a base class of") },
    ]);
  });

  it('starts twice with a class whose metadata object a custom decorator froze', async () => {
    const freeze = (_target: unknown, context: ClassDecoratorContext) => {
      Object.freeze(context.metadata);
    };
    @freeze
    class FrozenController {
      @first.Get('/x')
      x() {
        return { ok: true };
      }
    }
    for (let round = 0; round < 2; round++) {
      const app = createApplication({
        plugins: [RuntimePlugin(), first.DecoratorPlugin({ controllers: [FrozenController] })],
      });
      await app.start();
      await app.stop();
    }
  });

  it('starts for a method-only class this copy already read, used by a second application', async () => {
    class MethodOnlyController {
      @first.Get('/ping')
      ping() {
        return { ok: true };
      }
    }
    // The first application reads the class: its pending writes drain into
    // this copy's store.
    const firstApp = createApplication({
      plugins: [RuntimePlugin(), first.DecoratorPlugin({ controllers: [MethodOnlyController] })],
    });
    await firstApp.start();
    await firstApp.stop();
    // A second application lists the same class again.
    const secondApp = createApplication({
      plugins: [RuntimePlugin(), first.DecoratorPlugin({ controllers: [MethodOnlyController] })],
    });
    await secondApp.start();
    await secondApp.stop();
  });
});

describe('assertSameCopy', () => {
  it('prints unknown version for a foreign entry without a version string', () => {
    @first.Controller('/marked')
    class Marked {}
    const carrier = ownCarrierOf(Marked);
    carrier[COPIES_KEY] = [{}, { version: 42 }];
    expect(() => assertSameCopy(Marked)).toThrow(/unknown version/);
  });

  it('accepts a class with no metadata object', () => {
    class Bare {}
    expect(() => assertSameCopy(Bare)).not.toThrow();
  });
});
