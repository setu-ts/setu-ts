/**
 * A `Param('<name>')` whose name is not a `:name` in the route path warns
 * once, at startup, instead of resolving to `undefined` silently.
 *
 * @module
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { IPlugin, IPluginContext, IRuntimeServices, LogMetadata } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';

import { Controller, DecoratorPlugin, Get, Param, Params, Post } from '../../src/index.ts';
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

async function startWith(controllers: readonly (new () => object)[]): Promise<Warning[]> {
  const warnings: Warning[] = [];
  const app = createApplication({
    plugins: [
      testRuntimePlugin(),
      collectingLoggerPlugin(warnings),
      DecoratorPlugin({ controllers: [...controllers] }),
    ],
  });
  await app.start();
  await app.stop();
  return warnings;
}

const MESSAGE = 'Path parameter is not in the route path and will be undefined';

describe('a path parameter that is not in the route path', () => {
  beforeEach(() => {
    metadataStore.clear();
  });

  it('warns for a misspelt name, naming controller, handler, parameter and path', async () => {
    @Controller('/items')
    class ItemsController {
      @Get('/:id')
      @Params(Param('ID'))
      show(_id: string): string {
        return 'ok';
      }
    }
    const found = (await startWith([ItemsController])).filter((w) => w.message === MESSAGE);
    expect(found).toHaveLength(1);
    expect(found[0]?.metadata).toEqual({
      controller: 'ItemsController',
      handler: 'show',
      parameter: 'ID',
      path: '/items/:id',
    });
  });

  it('does not warn for the right name', async () => {
    @Controller('/items')
    class ItemsController {
      @Get('/:id')
      @Params(Param('id'))
      show(_id: string): string {
        return 'ok';
      }
    }
    expect((await startWith([ItemsController])).filter((w) => w.message === MESSAGE)).toEqual([]);
  });

  it('does not warn for an optional last parameter', async () => {
    @Controller('/items')
    class ItemsController {
      @Get('/:id?')
      @Params(Param('id'))
      show(_id: string): string {
        return 'ok';
      }
    }
    expect((await startWith([ItemsController])).filter((w) => w.message === MESSAGE)).toEqual([]);
  });

  it('does not warn for a parameter that comes from the controller prefix', async () => {
    @Controller('/tenants/:tenantId')
    class TenantsController {
      @Get('/:id')
      @Params(Param('tenantId'), Param('id'))
      show(_tenant: string, _id: string): string {
        return 'ok';
      }
    }
    expect((await startWith([TenantsController])).filter((w) => w.message === MESSAGE)).toEqual([]);
  });

  it('does not warn when two bindings of one method each carry the name', async () => {
    @Controller('/things')
    class ThingsController {
      @Get('/:id')
      @Post('/other/:id')
      @Params(Param('id'))
      show(_id: string): string {
        return 'ok';
      }
    }
    expect((await startWith([ThingsController])).filter((w) => w.message === MESSAGE)).toEqual([]);
  });

  it('does not warn when only one of the two bindings carries the name', async () => {
    @Controller('/items')
    class ItemsController {
      @Get('/')
      @Get('/:id')
      @Params(Param('id'))
      show(_id: string | undefined): string {
        return 'ok';
      }
    }
    expect((await startWith([ItemsController])).filter((w) => w.message === MESSAGE)).toEqual([]);
  });

  it('does not warn for a wildcard path or a wildcard parameter', async () => {
    @Controller('/files')
    class FilesController {
      @Get('/*')
      @Params(Param('wildcard'))
      show(_rest: string): string {
        return 'ok';
      }
    }
    expect((await startWith([FilesController])).filter((w) => w.message === MESSAGE)).toEqual([]);
  });
});
