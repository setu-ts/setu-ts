/**
 * A decorated method with no HTTP verb warns once, at startup.
 *
 * @module
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type {
  IPlugin,
  IPluginContext,
  IRuntimeServices,
  LogMetadata,
  MiddlewareFunction,
} from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';

import {
  ApiResponse,
  Controller,
  Ctx,
  DecoratorPlugin,
  Get,
  HttpCode,
  Module,
  OnEvent,
  Params,
  UseGuards,
} from '../../src/index.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

interface Warning {
  readonly message: string;
  readonly metadata?: LogMetadata;
}

function collectingLoggerPlugin(sink: Warning[]): IPlugin {
  const logger = {
    level: 'warn' as const,
    fatal: () => {},
    error: () => {},
    warn: (message: string, metadata?: LogMetadata) =>
      void sink.push(metadata === undefined ? { message } : { message, metadata }),
    info: () => {},
    debug: () => {},
    trace: () => {},
    child: () => logger,
  };
  return {
    name: 'logger',
    version: '1.0.0',
    provides: [CAPABILITIES.LOGGER],
    register(ctx: IPluginContext) {
      ctx.services.register(CAPABILITIES.LOGGER, logger);
    },
  };
}

function testRuntimePlugin(): IPlugin {
  return {
    name: 'runtime',
    version: '1.0.0',
    provides: [CAPABILITIES.RUNTIME],
    register(ctx: IPluginContext) {
      ctx.services.register<IRuntimeServices>(CAPABILITIES.RUNTIME, createFakeRuntime());
    },
  };
}

async function startWith(
  controllers: readonly (new () => object)[],
  modules: readonly (new () => object)[] = [],
): Promise<Warning[]> {
  const warnings: Warning[] = [];
  const app = createApplication({
    plugins: [
      testRuntimePlugin(),
      collectingLoggerPlugin(warnings),
      DecoratorPlugin({ controllers: [...controllers], modules: [...modules] }),
    ],
  });
  await app.start();
  await app.stop();
  return warnings;
}

const guard: MiddlewareFunction = (_ctx, next) => next();
const MESSAGE = 'Decorated method has no HTTP verb and registers no route';

describe('a decorated method with no HTTP verb', () => {
  beforeEach(() => {
    metadataStore.clear();
  });

  it('warns once per method with guards, params, or a status but no verb', async () => {
    @Controller('/orphans')
    class OrphansController {
      @UseGuards(guard)
      guarded(): void {}

      @Params(Ctx())
      bound(_ctx: unknown): void {}

      @HttpCode(201)
      coded(): void {}

      @ApiResponse({ status: 200, description: 'ok' })
      described(): void {}

      @Get('/real')
      real(): string {
        return 'real';
      }
    }
    const warnings = await startWith([OrphansController]);
    const found = warnings.filter((w) => w.message === MESSAGE);
    expect(found.map((w) => w.metadata?.['handler'])).toEqual([
      'guarded',
      'bound',
      'coded',
      'described',
    ]);
    expect(found[0]?.metadata).toEqual({
      controller: 'OrphansController',
      handler: 'guarded',
      hint: 'Add @Get(), @Post() or another verb, or remove the decorators.',
    });
  });

  it('does not warn for a method with an ingress decorator', async () => {
    @Controller('/events')
    class EventsController {
      @OnEvent('thing.happened')
      @Params(Ctx())
      handled(_ctx: unknown): void {}
    }
    expect((await startWith([EventsController])).filter((w) => w.message === MESSAGE)).toEqual([]);
  });

  it('does not warn for an override inheriting a verb from its base', async () => {
    @Controller('/base')
    class BaseController {
      @Get('/thing')
      @Params(Ctx())
      thing(_ctx: unknown): string {
        return 'base';
      }
    }
    @Controller('/child')
    class ChildController extends BaseController {
      @UseGuards(guard)
      override thing(_ctx: unknown): string {
        return 'child';
      }
    }
    expect((await startWith([ChildController])).filter((w) => w.message === MESSAGE)).toEqual([]);
  });

  it('warns for a controller that a module lists', async () => {
    @Controller('/listed')
    class ListedController {
      @UseGuards(guard)
      guarded(): void {}
    }
    @Module({ controllers: [ListedController] })
    class ListedModule {}
    const found = (await startWith([], [ListedModule])).filter((w) => w.message === MESSAGE);
    expect(found.map((w) => w.metadata?.['controller'])).toEqual(['ListedController']);
  });

  it('does not warn for a class-level guard record', async () => {
    @Controller('/guarded')
    @UseGuards(guard)
    class GuardedController {
      @Get('/')
      real(): string {
        return 'real';
      }
    }
    expect((await startWith([GuardedController])).filter((w) => w.message === MESSAGE)).toEqual([]);
  });

  it('does not warn for a normal route', async () => {
    @Controller('/plain')
    class PlainController {
      @Get('/')
      @Params(Ctx())
      real(_ctx: unknown): string {
        return 'real';
      }
    }
    expect(await startWith([PlainController])).toEqual([]);
  });
});
